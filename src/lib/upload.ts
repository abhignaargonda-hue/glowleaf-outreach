import { ensureSchema, q, logEvent } from "./db";
import { parseRoster, fileErrorSubject, type FileError } from "./roster";
import { fileErrorBody } from "./templates";
import { gmailStatus } from "./gmail";
import { sendGuarded } from "./outbox";
import { runTick } from "./engine";

export type UploadResponse =
  | { httpStatus: 200; body: { status: "accepted"; upload_id: number; invites: { invite_id: string; creator_id: string; status: string }[]; gmail: string; check?: unknown } }
  | { httpStatus: 400; body: { status: "rejected"; upload_id?: number; errors: string[]; error_details: FileError[]; manager_notified: string[]; gmail?: string } };

export async function handleUpload(file: { name: string; bytes: ArrayBuffer } | null): Promise<UploadResponse> {
  if (!file) {
    const e: FileError = { sheet: null, row: null, message: "No file received: send the .xlsx in the multipart form field 'file'.", invite_ids: [] };
    return { httpStatus: 400, body: { status: "rejected", errors: [e.message], error_details: [e], manager_notified: [] } };
  }

  const parsed = await parseRoster(file.bytes);
  await ensureSchema();
  const gs = await gmailStatus();

  if (!parsed.ok) {
    const rows = await q<{ id: number }>(`INSERT INTO uploads (filename, status, errors) VALUES ($1, 'rejected', $2) RETURNING id`, [file.name, JSON.stringify(parsed.errors)]);
    const uploadId = rows[0].id;
    await logEvent("warn", `Upload "${file.name}" rejected with ${parsed.errors.length} error(s). Nothing was sent to creators.`, uploadId);
    const notified: string[] = [];
    if (parsed.managerEmails.length && gs.connected) {
      const subject = fileErrorSubject(parsed.errors);
      const body = fileErrorBody(file.name, parsed.errors);
      for (const mgr of parsed.managerEmails) {
        const r = await sendGuarded({ kind: "file_error", uploadId, inviteRef: null, to: mgr, subject, body, fee: null });
        if (r.status === "sent") notified.push(mgr);
      }
    } else if (parsed.managerEmails.length && !gs.connected) {
      await logEvent("warn", `File-error email not sent: ${gs.message}`, uploadId);
    }
    return {
      httpStatus: 400,
      body: {
        status: "rejected",
        upload_id: uploadId,
        errors: parsed.errors.map((e) => e.message),
        error_details: parsed.errors,
        manager_notified: notified,
        ...(gs.connected ? {} : { gmail: gs.message }),
      },
    };
  }

  const up = await q<{ id: number }>(`INSERT INTO uploads (filename, status) VALUES ($1, 'accepted') RETURNING id`, [file.name]);
  const uploadId = up[0].id;
  const creatorRef = new Map<string, number>();
  for (const c of parsed.creators) {
    const r = await q<{ id: number }>(
      `INSERT INTO creators (upload_id, creator_id, name, email, niche, standard_fee, max_fee, row_num) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [uploadId, c.creator_id, c.name, c.email, c.niche, c.standard_fee, c.max_fee, c.row],
    );
    creatorRef.set(c.creator_id, r[0].id);
  }
  const feeOf = new Map(parsed.creators.map((c) => [c.creator_id, c.standard_fee]));
  for (const i of parsed.invites) {
    await q(
      `INSERT INTO invites (upload_id, invite_id, creator_ref, campaign, deliverables, post_deadline, manager_email, sheet_order, offered_fee, last_action)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Accepted; offer queued')`,
      [uploadId, i.invite_id, creatorRef.get(i.creator_id), i.campaign, i.deliverables, i.post_deadline, i.manager_email, i.order, feeOf.get(i.creator_id)],
    );
  }
  await logEvent("info", `Upload "${file.name}" accepted: ${parsed.invites.length} invitation(s).`, uploadId);

  // Send the offers right away (waits briefly if another check holds the lock).
  let check: unknown = undefined;
  if (gs.connected) check = await runTick({ waitForLockMs: 15000 });
  else await logEvent("warn", `Offers not sent yet. ${gs.message}`, uploadId);

  return {
    httpStatus: 200,
    body: {
      status: "accepted",
      upload_id: uploadId,
      invites: parsed.invites.map((i) => ({ invite_id: i.invite_id, creator_id: i.creator_id, status: "waiting" })),
      gmail: gs.message,
      check,
    },
  };
}
