import { randomUUID } from "crypto";
import { ensureSchema, q, logEvent, type Row } from "./db";
import { gmailStatus, listMessageIds, getMessage, moveSpamToInbox, type InboxMessage } from "./gmail";
import { classifyReply, draftBody, geminiConfigured } from "./ai";
import { decide, CLOSED, uncoveredRights, type AiLabel, type InviteState, type Status } from "./rules";
import { creatorSubject, creatorTemplate, escalationBody, escalationSubject, SUMMARY_SUBJECT, type CreatorKind } from "./templates";
import { sendGuarded, retryFailed } from "./outbox";

export const reminderMinutes = () => Number(process.env.REMINDER_MINUTES) || 30;
export const noResponseMinutes = () => Number(process.env.NO_RESPONSE_MINUTES) || 60;

const TIME_BUDGET_MS = 45_000;

/* ---------------- lock ---------------- */

async function acquireLock(holder: string): Promise<boolean> {
  const rows = await q(
    `UPDATE tick_lock SET locked_until = now() + interval '90 seconds', holder = $1
      WHERE id = 1 AND locked_until < now() RETURNING id`,
    [holder],
  );
  return rows.length > 0;
}

async function releaseLock(holder: string) {
  await q(`UPDATE tick_lock SET locked_until = 'epoch' WHERE id = 1 AND holder = $1`, [holder]);
}

/** Waits up to `waitMs` for the lock (used right after an upload so offers go out immediately). */
async function acquireLockWait(holder: string, waitMs: number): Promise<boolean> {
  const until = Date.now() + waitMs;
  while (true) {
    if (await acquireLock(holder)) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/* ---------------- helpers ---------------- */

type Invite = Row & {
  id: number;
  upload_id: number;
  invite_id: string;
  status: Status;
  offered_fee: number;
  standard_fee: number;
  max_fee: number;
  creator_name: string;
  creator_email: string;
  deliverables: string;
  campaign: string;
  post_deadline: string;
  manager_email: string;
};

const INVITE_SELECT = `
  SELECT i.*, c.name AS creator_name, c.email AS creator_email, c.standard_fee, c.max_fee, c.creator_id
    FROM invites i JOIN creators c ON c.id = i.creator_ref JOIN uploads u ON u.id = i.upload_id
   WHERE u.status = 'accepted'`;

async function loadInvite(id: number): Promise<Invite | null> {
  const rows = await q<Invite>(`${INVITE_SELECT} AND i.id = $1`, [id]);
  return rows[0] ?? null;
}

const firstName = (n: string) => (n || "there").trim().split(/\s+/)[0] || "there";

function aiDraftingEnabled(): boolean {
  return geminiConfigured() && process.env.AI_DRAFTING !== "off";
}

/** Subject from code; body drafted by Gemini (checked) or the fixed template. */
async function composeCreatorEmail(kind: CreatorKind, inv: Invite, fee: number | null) {
  const ctx = { invite_id: inv.invite_id, creator_name: inv.creator_name, campaign: inv.campaign, deliverables: inv.deliverables, post_deadline: inv.post_deadline };
  const subject = creatorSubject(kind, ctx);
  if (kind !== "passed_on" && aiDraftingEnabled()) {
    const d = await draftBody({ kind, firstName: firstName(inv.creator_name), campaign: inv.campaign, deliverables: inv.deliverables, post_deadline: inv.post_deadline, fee });
    if (d.body !== null) return { subject, body: d.body, draftedBy: "ai" as const, note: undefined };
    return { subject, body: creatorTemplate(kind, ctx, fee), draftedBy: "template" as const, note: `AI draft rejected: ${d.reason}` };
  }
  return { subject, body: creatorTemplate(kind, ctx, fee), draftedBy: "template" as const, note: undefined };
}

async function isDoNotEmail(email: string) {
  return (await q(`SELECT 1 FROM do_not_email WHERE email = $1`, [email.toLowerCase()])).length > 0;
}

async function closeInvite(id: number, status: Status, finalFee: number | null, action: string) {
  await q(
    `UPDATE invites SET status = $2, final_fee = $3, closed_at = now(), last_action = $4 WHERE id = $1 AND status = 'waiting'`,
    [id, status, status === "CONFIRMED" ? finalFee : null, action],
  );
}

/* ---------------- 3.2 offers ---------------- */

async function sendPendingOffers(deadline: number): Promise<number> {
  const pending = await q<Invite>(
    `${INVITE_SELECT} AND i.status = 'waiting' AND i.last_sent_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.invite_ref = i.id AND m.kind = 'offer' AND m.status <> 'blocked')
     ORDER BY i.upload_id, i.sheet_order LIMIT 30`,
  );
  let sent = 0;
  // one offer at a time with a 3-second pause between sends; anything left over goes out on the next check
  let first = true;
  for (const inv of pending) {
    if (Date.now() > deadline) break;
    if (!first) await new Promise((r) => setTimeout(r, 3000));
    first = false;
    await (async () => {
        if (await isDoNotEmail(inv.creator_email)) {
          await closeInvite(inv.id, "DECLINED", null, "Creator is on the do-not-email list: not contacted");
          return;
        }
        const fee = inv.standard_fee; // offered = S
        const mail = await composeCreatorEmail("offer", inv, fee);
        const r = await sendGuarded({ kind: "offer", uploadId: inv.upload_id, inviteRef: inv.id, to: inv.creator_email, subject: mail.subject, body: mail.body, fee, draftedBy: mail.draftedBy, note: mail.note });
        if (r.status !== "blocked") {
          await q(`UPDATE invites SET last_action = $2 WHERE id = $1`, [inv.id, r.status === "sent" ? `Offer sent at ${fee}` : `Offer at ${fee}: send failed, will retry on the next check`]);
          if (r.status === "sent") sent++;
        } else {
          await q(`UPDATE invites SET last_action = $2 WHERE id = $1`, [inv.id, `Offer blocked: ${r.reason}`]);
        }
    })();
  }
  return sent;
}

/* ---------------- 3.3 replies ---------------- */

type Match = { invite: Invite } | { ignored: string };

/** For matching replies only: lowercase and drop any +tag before @ (abc+x@gmail.com == ABC@gmail.com). */
export function normalizeSender(email: string): string {
  return email.trim().toLowerCase().replace(/\+[^@]*@/, "@");
}
const sameSender = (a: string, b: string) => normalizeSender(a) === normalizeSender(b);

async function matchReply(msg: InboxMessage, ourAddress: string): Promise<Match> {
  if (msg.fromEmail === ourAddress) return { ignored: "sent by our own address" };
  // 1) by Gmail thread
  const byThread = await q<Invite>(
    `${INVITE_SELECT} AND (i.gmail_thread_id = $1 OR i.id IN (SELECT invite_ref FROM messages WHERE direction = 'out' AND gmail_thread_id = $1 AND invite_ref IS NOT NULL))
     ORDER BY i.upload_id DESC`,
    [msg.threadId],
  );
  if (byThread.length) {
    const mine = byThread.find((i) => sameSender(i.creator_email, msg.fromEmail));
    if (mine) return { invite: mine };
    return { ignored: `in an invitation thread but not from the invited creator (${byThread[0].invite_id})` };
  }
  // 2) by [INV-xxx] in the subject AND sender = that invitation's creator (latest open upload)
  const ids = [...msg.subject.matchAll(/\[(INV-[^\]\s]+)\]/gi)].map((m) => m[1].toUpperCase());
  for (const id of ids) {
    const rows = await q<Invite>(
      `${INVITE_SELECT} AND upper(i.invite_id) = $1 AND regexp_replace(lower(trim(c.email)), '\\+[^@]*@', '@') = $2 AND u.created_at <= to_timestamp($3 / 1000.0)
       ORDER BY (u.completed_at IS NULL) DESC, u.created_at DESC LIMIT 1`,
      [id, normalizeSender(msg.fromEmail), msg.dateMs],
    );
    if (rows.length) return { invite: rows[0] };
  }
  if (ids.length) return { ignored: `subject mentions ${ids.join(", ")} but the sender is not that invitation's creator` };
  return { ignored: "not related to any invitation" };
}

/* ---------------- bounces ---------------- */

const BOUNCE_SENDER = /^(mailer-daemon|postmaster)@/i;
const BOUNCE_REASONS = [/You have reached a limit for sending mail[^\n]*/i, /Message blocked[^\n]*/i, /Address not found[^\n]*/i, /The email account that you tried to reach[^\n]*/i, /(550|552|553|554)[ .\d]*[^\n]*/];

export function isBounce(msg: InboxMessage): boolean {
  return BOUNCE_SENDER.test(msg.fromEmail) || /Mail Delivery (Subsystem|System)/i.test(msg.from);
}

export function bounceReason(text: string): string {
  for (const re of BOUNCE_REASONS) {
    const m = text.match(re);
    if (m) return m[0].trim().slice(0, 300);
  }
  const line = text.split(/\n/).map((l) => l.replace(/^\*+|\*+$/g, "").trim()).find((l) => l.length > 10);
  return (line ?? "Delivery failed").slice(0, 300);
}

/** Marks the outgoing email in the bounced thread as "bounced" and logs the reason. Returns true if handled. */
async function handleBounce(msg: InboxMessage): Promise<boolean> {
  if (!isBounce(msg)) return false;
  const out = await q(
    `SELECT id, to_email, subject, upload_id FROM messages
      WHERE direction = 'out' AND status = 'sent' AND gmail_thread_id = $1 AND sent_at <= to_timestamp($2 / 1000.0)
      ORDER BY sent_at DESC LIMIT 1`,
    [msg.threadId, msg.dateMs + 60000],
  );
  if (!out.length) return false; // not a thread we sent to: handled as an ordinary ignored message
  const reason = bounceReason(msg.text);
  await q(`UPDATE messages SET status = 'bounced', error = $2 WHERE id = $1`, [out[0].id, `Bounced: ${reason}`]);
  await q(
    `INSERT INTO messages (direction, kind, upload_id, from_email, subject, body, status, gmail_message_id, gmail_thread_id, note, created_at)
     VALUES ('in', 'bounce', $1, $2, $3, $4, 'ignored', $5, $6, $7, to_timestamp($8 / 1000.0)) ON CONFLICT (gmail_message_id) DO NOTHING`,
    [out[0].upload_id, msg.fromEmail, msg.subject, msg.text, msg.gmailId, msg.threadId, `Bounce for "${out[0].subject}" to ${out[0].to_email}`, msg.dateMs],
  );
  await logEvent("error", `Email bounced: "${out[0].subject}" to ${out[0].to_email}. Reason: ${reason}`, out[0].upload_id);
  return true;
}

function describeRights(label: AiLabel, deliverables: string): string {
  const r = uncoveredRights(label, deliverables);
  const parts = [];
  if (r.exclusivity) parts.push("exclusivity");
  if (r.ad_usage) parts.push("the right to reuse content in ads");
  return parts.join(" and ") || "a rights request";
}

function quoteFor(label: AiLabel, text: string): string {
  if (label.rights_request.quote.trim()) return label.rights_request.quote.trim();
  const sentence = text.split(/(?<=[.!?])\s+|\n+/).find((s) => /exclusiv|ads?\b|usage|rights|whitelist|reuse|boost/i.test(s));
  return (sentence ?? text).trim().slice(0, 500);
}

async function sendEscalation(inv: Invite, label: AiLabel, text: string, statusForEmail: string) {
  const body = escalationBody({
    invite_id: inv.invite_id,
    creator_name: inv.creator_name,
    creator_email: inv.creator_email,
    campaign: inv.campaign,
    deliverables: inv.deliverables,
    request: describeRights(label, inv.deliverables),
    quote: quoteFor(label, text),
    fee_asked: label.fee,
    standard_fee: inv.standard_fee,
    max_fee: inv.max_fee,
    current_status: statusForEmail,
  });
  return sendGuarded({ kind: "escalation", uploadId: inv.upload_id, inviteRef: inv.id, to: inv.manager_email, subject: escalationSubject(inv.invite_id), body, fee: null });
}

async function applyReply(inv: Invite, msg: InboxMessage, label: AiLabel): Promise<string> {
  const state: InviteState = {
    status: inv.status,
    offered: inv.offered_fee,
    S: inv.standard_fee,
    M: inv.max_fee,
    counter_used: inv.counter_used,
    clarification_used: inv.clarification_used,
    fee_confirm_used: inv.fee_confirm_used,
    deliverables: inv.deliverables,
  };
  const d = decide(state, label);

  // record the reply first (unique Gmail id = never processed twice)
  try {
    await q(
      `INSERT INTO messages (direction, kind, upload_id, invite_ref, from_email, to_email, subject, body, status, gmail_message_id, gmail_thread_id, ai_label, rule_row, note, created_at)
       VALUES ('in', 'reply', $1, $2, $3, NULL, $4, $5, 'processed', $6, $7, $8, $9, $10, to_timestamp($11 / 1000.0))`,
      [inv.upload_id, inv.id, msg.fromEmail, msg.subject, msg.text, msg.gmailId, msg.threadId, JSON.stringify(label), d.row, d.note || null, msg.dateMs],
    );
  } catch (e) {
    if (/duplicate key|unique/i.test((e as Error).message)) return "already processed";
    throw e;
  }
  await q(`UPDATE invites SET last_rfc_message_id = COALESCE($2, last_rfc_message_id), gmail_thread_id = COALESCE(gmail_thread_id, $3) WHERE id = $1`, [inv.id, msg.rfcMessageId, msg.threadId]);

  // opt-out: do-not-email list + close all of this creator's other open invitations
  if (d.optOut) {
    await q(`INSERT INTO do_not_email (email, source) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`, [inv.creator_email, `${inv.invite_id} reply`]);
    const others = await q(
      `SELECT i.id FROM invites i JOIN creators c ON c.id = i.creator_ref WHERE c.email = $1 AND i.status = 'waiting' AND i.id <> $2`,
      [inv.creator_email, inv.id],
    );
    for (const o of others) await closeInvite(o.id, "DECLINED", null, `Creator opted out on ${inv.invite_id}: declined, not contacted again`);
  }

  if (d.escalate) {
    await sendEscalation(inv, label, msg.text, CLOSED.has(d.newStatus) ? d.newStatus : inv.status);
  }

  const closing = d.newStatus !== inv.status && CLOSED.has(d.newStatus);
  let action = d.note || `Rule ${d.row}`;
  let sentToCreator = false;
  if (d.creatorEmail) {
    const mail = await composeCreatorEmail(d.creatorEmail, inv, d.emailFee);
    const r = await sendGuarded(
      { kind: d.creatorEmail, uploadId: inv.upload_id, inviteRef: inv.id, to: inv.creator_email, subject: mail.subject, body: mail.body, fee: d.emailFee, draftedBy: mail.draftedBy, note: mail.note },
      { closingNow: closing },
    );
    sentToCreator = r.status !== "blocked";
    action = `Rule ${d.row}: ${mail.subject}${r.status === "blocked" ? ` (blocked: ${r.reason})` : r.status === "failed" ? " (send failed, will retry)" : ""}`;
  } else if (d.row !== "closed") {
    action = `Rule ${d.row}: ${d.note}`;
  }

  if (d.row === "closed") {
    // status unchanged; only the action log moves
    await q(`UPDATE invites SET last_action = $2 WHERE id = $1`, [inv.id, `Late reply: ${d.note}`]);
    return action;
  }

  // offered fee, one-time steps and the timer are updated by the outbox only once the email is actually sent
  void sentToCreator;
  await q(`UPDATE invites SET last_action = $2 WHERE id = $1`, [inv.id, action]);
  if (closing) await closeInvite(inv.id, d.newStatus, d.finalFee, action);
  return action;
}

async function readReplies(deadline: number, ourAddress: string): Promise<{ processed: number; ignored: number; pendingInvites: Set<number> }> {
  const pendingInvites = new Set<number>();
  const since = await q(`SELECT min(created_at) AS t FROM uploads WHERE status = 'accepted' AND created_at > now() - interval '30 days'`);
  if (!since[0]?.t) return { processed: 0, ignored: 0, pendingInvites };
  const afterSec = Math.floor(new Date(since[0].t).getTime() / 1000) - 60;
  // reads the inbox and Spam (never Trash)
  const ids = await listMessageIds(`-from:me -in:sent -in:drafts -in:chats -in:trash after:${afterSec}`, 300, true);
  if (!ids.length) return { processed: 0, ignored: 0, pendingInvites };
  const known = await q<{ gmail_message_id: string }>(`SELECT gmail_message_id FROM messages WHERE gmail_message_id = ANY($1)`, [ids.map((x) => x.id)]);
  const knownSet = new Set(known.map((k) => k.gmail_message_id));
  const fresh = ids.filter((x) => !knownSet.has(x.id));

  const msgs: InboxMessage[] = [];
  for (const m of fresh) {
    if (Date.now() > deadline) break;
    try {
      msgs.push(await getMessage(m.id));
    } catch (e) {
      await logEvent("error", `Could not read Gmail message ${m.id}: ${(e as Error).message}`);
    }
  }
  msgs.sort((a, b) => a.dateMs - b.dateMs);

  let processed = 0;
  let ignored = 0;
  const stalled = new Set<number>(); // invitations whose earlier reply could not be labelled
  for (const msg of msgs) {
    if (Date.now() > deadline) break;
    if (await handleBounce(msg)) {
      ignored++;
      continue;
    }
    const match = await matchReply(msg, ourAddress);
    if ("ignored" in match) {
      await q(
        `INSERT INTO messages (direction, kind, from_email, subject, body, status, gmail_message_id, gmail_thread_id, note, created_at)
         VALUES ('in', 'ignored', $1, $2, $3, 'ignored', $4, $5, $6, to_timestamp($7 / 1000.0)) ON CONFLICT (gmail_message_id) DO NOTHING`,
        [msg.fromEmail, msg.subject, msg.text, msg.gmailId, msg.threadId, `Ignored: ${match.ignored}`, msg.dateMs],
      );
      ignored++;
      continue;
    }
    const inv = match.invite;
    if (stalled.has(inv.id)) {
      pendingInvites.add(inv.id);
      continue;
    }
    let label: AiLabel;
    try {
      label = await classifyReply({ replyText: msg.text, offeredFee: inv.offered_fee, deliverables: inv.deliverables });
    } catch (e) {
      // Never turn an AI failure into "unclear": leave the reply for the next check.
      stalled.add(inv.id);
      pendingInvites.add(inv.id);
      await logEvent("error", `AI could not label the reply from ${msg.fromEmail} on ${inv.invite_id} (tried twice): ${(e as Error).message}. Left for the next check.`, inv.upload_id);
      continue;
    }
    const fresh = await loadInvite(inv.id); // state may have changed earlier in this loop
    if (!fresh) continue;
    await applyReply(fresh, msg, label);
    processed++;
    if (msg.labelIds?.includes("SPAM")) {
      try {
        await moveSpamToInbox(msg.gmailId);
        await logEvent("info", `Moved ${fresh.invite_id} reply from ${msg.fromEmail} out of Spam into the inbox.`, fresh.upload_id);
      } catch (e) {
        await logEvent("warn", `Could not move a reply out of Spam: ${(e as Error).message}`, fresh.upload_id);
      }
    }
  }
  return { processed, ignored, pendingInvites };
}

/* ---------------- 3.4 timers ---------------- */

async function runTimers(skip: Set<number>): Promise<{ reminders: number; noResponse: number }> {
  const R = reminderMinutes();
  const N = noResponseMinutes();
  let reminders = 0;
  let noResponse = 0;
  const due = await q<Invite>(
    `${INVITE_SELECT} AND i.status = 'waiting' AND i.last_sent_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.invite_ref = i.id AND m.direction = 'out' AND m.status IN ('pending', 'failed') AND m.attempts < 2)
       AND ((NOT i.reminder_used AND i.last_sent_at <= now() - make_interval(mins => $1))
         OR (i.reminder_used AND i.last_sent_at <= now() - make_interval(mins => $2)))
     ORDER BY i.last_sent_at LIMIT 50`,
    [R, N],
  );
  for (const inv of due) {
    if (skip.has(inv.id)) continue; // a reply is waiting to be labelled
    if (!inv.reminder_used) {
      const mail = await composeCreatorEmail("reminder", inv, inv.offered_fee);
      const r = await sendGuarded({ kind: "reminder", uploadId: inv.upload_id, inviteRef: inv.id, to: inv.creator_email, subject: mail.subject, body: mail.body, fee: inv.offered_fee, draftedBy: mail.draftedBy, note: mail.note });
      if (r.status === "blocked" && r.reason !== "duplicate action") {
        // can never be sent (e.g. do-not-email): count it so the invitation can still reach NO_RESPONSE
        await q(`UPDATE invites SET reminder_used = true, last_sent_at = now(), last_action = $2 WHERE id = $1 AND status = 'waiting'`, [inv.id, `Reminder blocked: ${r.reason}`]);
      } else {
        await q(`UPDATE invites SET last_action = $2 WHERE id = $1`, [
          inv.id,
          r.status === "sent" ? `Reminder sent after ${R} min with no reply` : `Reminder send failed, will retry on the next check`,
        ]);
      }
      if (r.status === "sent") reminders++;
    } else {
      await closeInvite(inv.id, "NO_RESPONSE", null, `No reply ${N} min after the reminder: no response`);
      noResponse++;
    }
  }
  return { reminders, noResponse };
}

/* ---------------- 3.7 summary ---------------- */

export function summaryLine(inv: { invite_id: string; status: string; final_fee: number | null }): string {
  const fee = inv.status === "CONFIRMED" && inv.final_fee !== null ? String(inv.final_fee) : "-";
  return `${inv.invite_id} | ${inv.status} | ${fee}`;
}

async function sendSummaries(): Promise<number> {
  const uploads = await q(
    `SELECT u.id FROM uploads u WHERE u.status = 'accepted' AND u.completed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM invites i WHERE i.upload_id = u.id AND i.status = 'waiting')
       AND EXISTS (SELECT 1 FROM invites i WHERE i.upload_id = u.id)`,
  );
  let sent = 0;
  for (const u of uploads) {
    const invites = await q(`SELECT invite_id, status, final_fee, manager_email FROM invites WHERE upload_id = $1 ORDER BY sheet_order`, [u.id]);
    const managers = [...new Set(invites.map((i) => i.manager_email as string))];
    for (const mgr of managers) {
      const body = invites.filter((i) => i.manager_email === mgr).map((i) => summaryLine(i as never)).join("\n");
      // unique (upload, manager): only one summary per manager per upload, even with two checks at once
      const ins = await q(`INSERT INTO summaries (upload_id, manager_email, body) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id`, [u.id, mgr, body]);
      if (!ins.length) continue;
      const r = await sendGuarded({ kind: "summary", uploadId: u.id, inviteRef: null, to: mgr, subject: SUMMARY_SUBJECT, body, fee: null });
      if (r.messageRef) await q(`UPDATE summaries SET message_ref = $2 WHERE id = $1`, [ins[0].id, r.messageRef]);
      if (r.status === "sent") sent++;
    }
    await q(`UPDATE uploads SET completed_at = now() WHERE id = $1`, [u.id]);
    await logEvent("info", `All invitations closed: summary sent to ${managers.join(", ")}`, u.id);
  }
  return sent;
}

/* ---------------- one check ---------------- */

export type TickResult = {
  ok: boolean;
  message: string;
  offers?: number;
  retried?: number;
  replies?: number;
  ignored?: number;
  reminders?: number;
  no_response?: number;
  summaries?: number;
};

export async function runTick(opts: { waitForLockMs?: number } = {}): Promise<TickResult> {
  try {
    await ensureSchema();
  } catch (e) {
    return { ok: false, message: `Database error: ${(e as Error).message}` };
  }
  const gs = await gmailStatus();
  if (!gs.connected) return { ok: false, message: gs.message };

  const holder = randomUUID();
  const got = opts.waitForLockMs ? await acquireLockWait(holder, opts.waitForLockMs) : await acquireLock(holder);
  if (!got) return { ok: true, message: "Another check is already running; skipped." };

  const deadline = Date.now() + TIME_BUDGET_MS;
  const result: TickResult = { ok: true, message: "Check complete." };
  try {
    const address = gs.address ?? "";
    result.offers = await sendPendingOffers(deadline);
    result.retried = await retryFailed();
    const rr = await readReplies(deadline, address.toLowerCase());
    result.replies = rr.processed;
    result.ignored = rr.ignored;
    const t = await runTimers(rr.pendingInvites);
    result.reminders = t.reminders;
    result.no_response = t.noResponse;
    result.summaries = await sendSummaries();
  } catch (e) {
    result.ok = false;
    result.message = `Check stopped early: ${(e as Error).message}`;
    await logEvent("error", result.message);
  } finally {
    await releaseLock(holder).catch(() => {});
  }
  return result;
}
