import { ensureSchema, q } from "./db";
import { gmailStatus } from "./gmail";
import { reminderMinutes, noResponseMinutes, summaryLine } from "./engine";
import { geminiConfigured, geminiModel } from "./ai";

export async function uploadDetails(uploadId: number) {
  const up = (await q(`SELECT * FROM uploads WHERE id = $1`, [uploadId]))[0];
  if (!up) return null;
  const R = reminderMinutes();
  const N = noResponseMinutes();
  const invites = await q(
    `SELECT i.*, c.creator_id, c.name AS creator_name, c.email AS creator_email, c.standard_fee, c.max_fee
       FROM invites i JOIN creators c ON c.id = i.creator_ref WHERE i.upload_id = $1 ORDER BY i.sheet_order`,
    [uploadId],
  );
  const summaries = await q(`SELECT manager_email, body, created_at FROM summaries WHERE upload_id = $1 ORDER BY id`, [uploadId]);
  return {
    upload_id: up.id,
    filename: up.filename,
    created_at: up.created_at,
    status: up.status,
    errors: up.errors ?? [],
    completed: !!up.completed_at,
    invites: invites.map((i) => {
      let next_timer: { what: string; due_at: string } | null = null;
      if (i.status === "waiting" && i.last_sent_at) {
        const base = new Date(i.last_sent_at).getTime();
        next_timer = i.reminder_used
          ? { what: "no response", due_at: new Date(base + N * 60000).toISOString() }
          : { what: "reminder", due_at: new Date(base + R * 60000).toISOString() };
      }
      return {
        invite_id: i.invite_id,
        creator_id: i.creator_id,
        creator: i.creator_name,
        creator_email: i.creator_email,
        campaign: i.campaign,
        manager_email: i.manager_email,
        status: i.status,
        fee: i.status === "CONFIRMED" ? i.final_fee : null,
        offered_fee: i.offered_fee,
        standard_fee: i.standard_fee,
        max_fee: i.max_fee,
        last_action: i.last_action,
        last_sent_at: i.last_sent_at,
        closed_at: i.closed_at,
        reminder_used: i.reminder_used,
        counter_used: i.counter_used,
        clarification_used: i.clarification_used,
        fee_confirm_used: i.fee_confirm_used,
        next_timer,
      };
    }),
    summary_lines: up.status === "accepted" ? invites.map((i) => summaryLine(i as never)) : [],
    summaries: summaries.map((s) => ({ manager_email: s.manager_email, text: s.body, sent_at: s.created_at })),
  };
}

export async function pageState() {
  const gmail = await gmailStatus();
  const base = {
    gmail,
    ai: { configured: geminiConfigured(), model: geminiModel() },
    timers: { reminder_minutes: reminderMinutes(), no_response_minutes: noResponseMinutes() },
  };
  try {
    await ensureSchema();
  } catch (e) {
    return { ...base, db_error: (e as Error).message, upload: null, outbox: [], inbox: [], events: [] };
  }
  const latest = (await q(`SELECT id FROM uploads ORDER BY id DESC LIMIT 1`))[0];
  const upload = latest ? await uploadDetails(latest.id) : null;
  const outbox = await q(
    `SELECT m.id, m.created_at, m.sent_at, m.to_email, m.subject, m.body, m.kind, m.status, m.error, m.fee, m.drafted_by, m.note, m.upload_id
       FROM messages m WHERE m.direction = 'out' ORDER BY m.id DESC LIMIT 200`,
  );
  const inbox = await q(
    `SELECT m.id, m.created_at, m.from_email, m.subject, m.body, m.ai_label, m.rule_row, m.status, m.note, m.upload_id, i.invite_id
       FROM messages m LEFT JOIN invites i ON i.id = m.invite_ref WHERE m.direction = 'in' ORDER BY m.created_at DESC LIMIT 200`,
  );
  const events = await q(`SELECT created_at, level, text, upload_id FROM events ORDER BY id DESC LIMIT 300`);
  const uploads = await q(
    `SELECT u.id, u.filename, u.status, u.created_at, u.completed_at, jsonb_array_length(u.errors) AS error_count,
            (SELECT min(campaign) FROM invites i WHERE i.upload_id = u.id) AS campaign,
            (SELECT count(*)::int FROM invites i WHERE i.upload_id = u.id) AS total,
            (SELECT count(*)::int FROM invites i WHERE i.upload_id = u.id AND i.status <> 'waiting') AS closed
       FROM uploads u ORDER BY u.id DESC LIMIT 50`,
  );
  const dne = await q(`SELECT email FROM do_not_email ORDER BY created_at DESC`);
  return { ...base, upload, uploads, outbox, inbox, events, do_not_email: dne.map((d) => d.email) };
}
