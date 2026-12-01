/**
 * Every outgoing email goes through here. The section 3.9 guards are checked in code
 * before EVERY send (and again before a retry).
 */
import { q, logEvent, type Row } from "./db";
import { sendEmail } from "./gmail";
import { SUMMARY_SUBJECT, kindHasFee } from "./templates";
import { CLOSED } from "./rules";

export type OutKind =
  | "offer"
  | "reminder"
  | "clarification"
  | "fee_confirm"
  | "counter"
  | "confirmed"
  | "polite_no"
  | "passed_on"
  | "escalation"
  | "summary"
  | "file_error";

const CREATOR_KINDS = new Set<OutKind>(["offer", "reminder", "clarification", "fee_confirm", "counter", "confirmed", "polite_no", "passed_on"]);
/** Emails that are sent as part of closing an invitation (allowed at the moment of closing only). */
const CLOSING_KINDS = new Set<OutKind>(["confirmed", "polite_no", "passed_on"]);

export type OutInput = {
  kind: OutKind;
  uploadId: number;
  inviteRef: number | null;
  to: string;
  subject: string;
  body: string;
  fee: number | null;
  draftedBy?: "ai" | "template";
  note?: string;
};

export type SendOutcome = { status: "sent" | "failed" | "blocked"; reason?: string; messageRef?: number };

const MANAGER_SUBJECTS: Record<string, RegExp> = {
  escalation: /^ESCALATION \[[^\]]+\]$/,
  summary: new RegExp(`^${SUMMARY_SUBJECT}$`),
  file_error: /^(\[[^\]]+\])*\s?Roster file error: nothing was sent to creators$/,
};

type InviteCtx = Row & { max_fee: number; creator_email: string; upload_status: string };

async function inviteCtx(inviteRef: number): Promise<InviteCtx | null> {
  const rows = await q<InviteCtx>(
    `SELECT i.*, c.max_fee, c.email AS creator_email, u.status AS upload_status
       FROM invites i JOIN creators c ON c.id = i.creator_ref JOIN uploads u ON u.id = i.upload_id
      WHERE i.id = $1`,
    [inviteRef],
  );
  return rows[0] ?? null;
}

async function isDoNotEmail(email: string): Promise<boolean> {
  const rows = await q(`SELECT 1 FROM do_not_email WHERE email = $1`, [email.trim().toLowerCase()]);
  return rows.length > 0;
}

/**
 * Guards 1–5. `closingNow` is true only when the caller is closing the invitation with this very email
 * (confirmation / polite no / passed-on note), checked against the status BEFORE closing.
 */
async function checkGuards(m: OutInput, opts: { closingNow: boolean; isRetry: boolean }): Promise<string | null> {
  const isCreator = CREATOR_KINDS.has(m.kind);
  if (isCreator) {
    if (!m.inviteRef) return "creator email without an invitation";
    const inv = await inviteCtx(m.inviteRef);
    if (!inv) return "invitation not found";
    // Guard 5: bad file -> no outreach
    if (inv.upload_status !== "accepted") return "upload was rejected: no outreach allowed";
    // Guard 1: do-not-email
    if (await isDoNotEmail(m.to)) return `${m.to} is on the do-not-email list`;
    if (m.to.toLowerCase() !== String(inv.creator_email).toLowerCase()) return "recipient is not the invited creator";
    // Guard 2: fee cap
    if (m.fee !== null && m.fee > inv.max_fee) return `fee ${m.fee} is above this creator's max ${inv.max_fee}`;
    if (kindHasFee(m.kind as never) && m.fee === null) return "fee missing for an email that must state a fee";
    // Guard 3: subject must start with [INV-xxx]
    if (!m.subject.startsWith(`[${inv.invite_id}]`)) return `subject must start with [${inv.invite_id}]`;
    // Guard 4: closed invitation
    if (CLOSED.has(inv.status)) {
      const allowed = CLOSING_KINDS.has(m.kind) && (opts.closingNow || opts.isRetry);
      if (!allowed) return `invitation is closed (${inv.status})`;
    }
  } else {
    const re = MANAGER_SUBJECTS[m.kind];
    if (re && !re.test(m.subject)) return `manager subject "${m.subject}" does not match the locked format`;
  }
  return null;
}

async function threadFor(inviteRef: number | null): Promise<{ threadId: string | null; inReplyTo: string | null }> {
  if (!inviteRef) return { threadId: null, inReplyTo: null };
  const rows = await q(`SELECT gmail_thread_id, last_rfc_message_id FROM invites WHERE id = $1`, [inviteRef]);
  return { threadId: rows[0]?.gmail_thread_id ?? null, inReplyTo: rows[0]?.last_rfc_message_id ?? null };
}

const SENT_FLAG: Partial<Record<OutKind, string>> = {
  reminder: "reminder_used",
  counter: "counter_used",
  clarification: "clarification_used",
  fee_confirm: "fee_confirm_used",
};

async function deliver(messageRef: number, m: OutInput): Promise<SendOutcome> {
  const isCreator = CREATOR_KINDS.has(m.kind);
  const thread = isCreator ? await threadFor(m.inviteRef) : { threadId: null, inReplyTo: null };
  try {
    let r;
    let newThread = false;
    try {
      r = await sendEmail({ to: m.to, subject: m.subject, body: m.body, threadId: thread.threadId, inReplyTo: thread.inReplyTo });
    } catch (e) {
      // The stored thread is not in this Gmail account (e.g. Gmail was reconnected): send as a new email, same subject.
      if (!thread.threadId || !/Requested entity was not found|not found/i.test((e as Error).message)) throw e;
      await logEvent("warn", `Thread for ${m.subject} not found in Gmail; sending as a new email.`, m.uploadId);
      r = await sendEmail({ to: m.to, subject: m.subject, body: m.body, threadId: null, inReplyTo: null });
      newThread = true;
    }
    await q(
      `UPDATE messages SET status = 'sent', attempts = attempts + 1, sent_at = now(), gmail_message_id = $2, gmail_thread_id = $3, error = NULL WHERE id = $1`,
      [messageRef, r.gmailId, r.threadId],
    );
    if (isCreator && m.inviteRef) {
      // Only an email that was actually sent counts: it uses up its one-time step and starts the next timer.
      const flag = SENT_FLAG[m.kind];
      const setsOffer = m.kind === "offer" || m.kind === "counter" || m.kind === "fee_confirm";
      await q(
        `UPDATE invites SET
            gmail_thread_id = CASE WHEN $4 THEN $2 ELSE COALESCE(gmail_thread_id, $2) END,
            last_rfc_message_id = CASE WHEN $4 THEN $3 ELSE COALESCE($3, last_rfc_message_id) END,
            last_sent_at = now()
            ${flag ? `, ${flag} = true` : ""}
            ${setsOffer && m.fee !== null ? `, offered_fee = ${Number(m.fee)}` : ""}
          WHERE id = $1`,
        [m.inviteRef, r.threadId || null, r.messageId, newThread],
      );
    }
    return { status: "sent", messageRef };
  } catch (e) {
    const err = (e as Error).message;
    await q(`UPDATE messages SET status = 'failed', attempts = attempts + 1, error = $2 WHERE id = $1`, [messageRef, err]);
    await logEvent("error", `Send failed (${m.kind} to ${m.to}): ${err}. Will retry once on the next check.`, m.uploadId);
    return { status: "failed", reason: err, messageRef };
  }
}

/** Records the email in the outbox, checks every guard, then sends it. Never throws. */
export async function sendGuarded(m: OutInput, opts: { closingNow?: boolean } = {}): Promise<SendOutcome> {
  try {
    const blocked = await checkGuards(m, { closingNow: !!opts.closingNow, isRetry: false });
    if (blocked) {
      await q(
        `INSERT INTO messages (direction, kind, upload_id, invite_ref, to_email, subject, body, fee, status, error, drafted_by, note)
         VALUES ('out', $1, $2, $3, $4, $5, $6, $7, 'blocked', $8, $9, $10)`,
        [m.kind, m.uploadId, m.inviteRef, m.to, m.subject, m.body, m.fee, blocked, m.draftedBy ?? "template", m.note ?? null],
      );
      await logEvent("warn", `Blocked ${m.kind} to ${m.to}: ${blocked}`, m.uploadId);
      return { status: "blocked", reason: blocked };
    }
    // Guard 6: the unique index makes a second offer/reminder/counter/escalation/... for the same invitation impossible.
    let messageRef: number;
    try {
      const rows = await q<{ id: number }>(
        `INSERT INTO messages (direction, kind, upload_id, invite_ref, to_email, subject, body, fee, status, drafted_by, note)
         VALUES ('out', $1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9) RETURNING id`,
        [m.kind, m.uploadId, m.inviteRef, m.to, m.subject, m.body, m.fee, m.draftedBy ?? "template", m.note ?? null],
      );
      messageRef = rows[0].id;
    } catch (e) {
      if (/duplicate key|unique/i.test((e as Error).message)) {
        await logEvent("warn", `Blocked duplicate ${m.kind} for ${m.subject}: already sent once for this invitation`, m.uploadId);
        return { status: "blocked", reason: "duplicate action" };
      }
      throw e;
    }
    return await deliver(messageRef, m);
  } catch (e) {
    await logEvent("error", `Could not send ${m.kind} to ${m.to}: ${(e as Error).message}`, m.uploadId);
    return { status: "failed", reason: (e as Error).message };
  }
}

/** Retries failed sends once (attempts = 1), re-checking the guards first. */
export async function retryFailed(): Promise<number> {
  const rows = await q(`SELECT * FROM messages WHERE direction = 'out' AND status = 'failed' AND attempts < 2 ORDER BY id LIMIT 20`);
  let n = 0;
  for (const r of rows) {
    const m: OutInput = { kind: r.kind, uploadId: r.upload_id, inviteRef: r.invite_ref, to: r.to_email, subject: r.subject, body: r.body, fee: r.fee };
    const blocked = await checkGuards(m, { closingNow: false, isRetry: true });
    if (blocked) {
      await q(`UPDATE messages SET status = 'blocked', error = $2 WHERE id = $1`, [r.id, `retry blocked: ${blocked}`]);
      continue;
    }
    const out = await deliver(r.id, m);
    if (out.status === "sent") n++;
    else {
      await logEvent("error", `Retry failed (${m.kind} to ${m.to}); giving up on this email.`, m.uploadId);
      if (m.kind === "reminder" && m.inviteRef) {
        // Count the reminder as used so the invitation can still reach NO_RESPONSE and the summary goes out.
        await q(
          `UPDATE invites SET reminder_used = true, last_sent_at = now(), last_action = 'Reminder failed twice: counted as used' WHERE id = $1 AND status = 'waiting'`,
          [m.inviteRef],
        );
        await logEvent("warn", `Reminder for ${m.subject.slice(0, 12)} could not be sent after a retry; counted as used so the no-response timer can run.`, m.uploadId);
      }
    }
  }
  return n;
}
