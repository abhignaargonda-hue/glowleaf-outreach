/**
 * End-to-end test of the backend against the real database, with Gmail and Gemini replaced by
 * test doubles. Covers checklist sections A (files), B (correct output) and C (correct failure).
 *
 *   node --env-file=.env.local --import tsx scripts/e2e.mts
 *
 * WARNING: clears all uploads and the do-not-email list in the database it points at.
 */
import assert from "node:assert/strict";
import fs from "fs";
import ExcelJS from "exceljs";
import { useFakeGmail, type InboxMessage, type SendInput } from "../src/lib/gmail";
import { useFakeClassifier, type ClassifyInput } from "../src/lib/ai";
import { ensureSchema, q } from "../src/lib/db";
import { handleUpload } from "../src/lib/upload";
import { runTick } from "../src/lib/engine";
import { sendGuarded } from "../src/lib/outbox";
import { uploadDetails } from "../src/lib/state";

const OUR = "glowleaf.outreach@test.example";
type Sent = SendInput & { id: string; threadId: string; at: number };
const sent: Sent[] = [];
const inbox = new Map<string, InboxMessage>();
let seq = 0;
let clock = Date.now();
let failSends = 0;

useFakeGmail({
  address: OUR,
  async send(input) {
    if (failSends > 0) {
      failSends--;
      throw new Error("simulated Gmail API error");
    }
    if (input.threadId === "thread-gone") throw new Error("Requested entity was not found.");
    const id = `out-${++seq}`;
    const threadId = input.threadId || `thread-${seq}`;
    sent.push({ ...input, id, threadId, at: Date.now() });
    return { gmailId: id, threadId, messageId: `<${id}@test>` };
  },
  async list() {
    return [...inbox.values()].map((m) => ({ id: m.gmailId, threadId: m.threadId }));
  },
  async get(id) {
    const m = inbox.get(id);
    if (!m) throw new Error("no such message");
    return m;
  },
});

// Labels by reply text (the real app asks Gemini). "FAIL" simulates an API error.
const labels = new Map<string, unknown>();
let failNext = 0;
useFakeClassifier(async (input: ClassifyInput) => {
  // the classifier must never be given names or email addresses
  assert.ok(!/@/.test(JSON.stringify(input)), "classifier input contains an email address");
  if (failNext > 0) {
    failNext--;
    throw new Error("simulated Gemini outage");
  }
  const l = labels.get(input.replyText.trim());
  if (!l) throw new Error(`no test label for: ${input.replyText}`);
  return l;
});
const L = (intent: string, fee: number | null = null, extra: Partial<{ opt_out: boolean; exclusivity: boolean; ad_usage: boolean; quote: string }> = {}) => ({
  opt_out: !!extra.opt_out,
  rights_request: { exclusivity: !!extra.exclusivity, ad_usage: !!extra.ad_usage, quote: extra.quote ?? "" },
  intent,
  fee,
});

function reply(uploadThreadOf: (inv: string, email: string) => string | null, inviteId: string, from: string, text: string, label: unknown, opts: { inThread?: boolean; subject?: string } = {}) {
  labels.set(text.trim(), label);
  const id = `in-${++seq}`;
  clock = Math.max(clock + 1000, Date.now());
  const threadId = opts.inThread === false ? `thread-x${seq}` : (uploadThreadOf(inviteId, from) ?? `thread-x${seq}`);
  inbox.set(id, {
    gmailId: id,
    threadId,
    date: new Date(clock).toISOString(),
    dateMs: clock,
    from: `Someone <${from}>`,
    fromEmail: from.toLowerCase(),
    subject: opts.subject ?? `Re: [${inviteId}] Collaboration offer: Glow Serum Launch`,
    rfcMessageId: `<${id}@creator>`,
    text: `${text}\n\nOn Mon, 1 Dec 2026 at 10:00, Glowleaf <${OUR}> wrote:\n> old quoted text`.split("\n\nOn ")[0], // already stripped like getMessage does
  });
}

const sentTo = (email: string) => sent.filter((s) => s.to.toLowerCase() === email.toLowerCase());
const subjectsTo = (email: string) => sentTo(email).map((s) => s.subject);

async function makeRoster(path: string) {
  const wb = new ExcelJS.Workbook();
  const c = wb.addWorksheet("Creators");
  c.addRow(["creator_id", "name", "email", "niche", "standard_fee", "max_fee"]);
  for (let n = 1; n <= 13; n++) c.addRow([`C${String(n).padStart(3, "0")}`, `Creator ${n}`, `c${n}@test.example`, "Skincare", 10000, 14000]);
  const i = wb.addWorksheet("Invitations");
  i.addRow(["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"]);
  const mgr = (n: number) => (n === 5 ? "manager2@test.example" : "manager@test.example");
  for (let n = 1; n <= 13; n++) {
    const creator = n === 11 ? "C010" : `C${String(n).padStart(3, "0")}`; // INV-011 is a second invitation for C010
    i.addRow([`INV-${String(n).padStart(3, "0")}`, creator, "Glow Serum Launch", "1 Reel and 2 Stories", "2026-12-15", mgr(n)]);
  }
  await wb.xlsx.writeFile(path);
}

async function setLastSentMinutesAgo(uploadId: number, inviteId: string, minutes: number) {
  await q(`UPDATE invites SET last_sent_at = now() - make_interval(mins => $3) WHERE upload_id = $1 AND invite_id = $2`, [uploadId, inviteId, minutes]);
}

async function status(uploadId: number, inviteId: string) {
  return (await q(`SELECT status, final_fee, offered_fee FROM invites WHERE upload_id = $1 AND invite_id = $2`, [uploadId, inviteId]))[0];
}

const LOCKED_CREATOR = [
  /^\[INV-\d{3}\] Collaboration offer: Glow Serum Launch$/,
  /^\[INV-\d{3}\] Reminder: Collaboration offer$/,
  /^\[INV-\d{3}\] Quick clarification$/,
  /^\[INV-\d{3}\] Please confirm the fee$/,
  /^\[INV-\d{3}\] Our final offer$/,
  /^\[INV-\d{3}\] Confirmed: Glow Serum Launch$/,
  /^\[INV-\d{3}\] Thank you$/,
  /^\[INV-\d{3}\] Your request has been passed to our brand manager$/,
];
const LOCKED_MANAGER = [/^ESCALATION \[INV-\d{3}\]$/, /^Creator outreach summary$/, /^(\[INV-\d{3}\])* ?Roster file error: nothing was sent to creators$/];

let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

async function main() {
  await ensureSchema();
  await q(`DELETE FROM uploads`);
  await q(`DELETE FROM messages`);
  await q(`DELETE FROM do_not_email`);
  await q(`DELETE FROM events`);
  await q(`UPDATE tick_lock SET locked_until = 'epoch'`);

  console.log("A. Files");
  for (const f of fs.readdirSync("tests/files").filter((x) => x.startsWith("V")).sort()) {
    await step(`${f} rejected, no creator email`, async () => {
      const before = sent.length;
      const r = await handleUpload({ name: f, bytes: fs.readFileSync(`tests/files/${f}`).buffer as ArrayBuffer });
      assert.equal(r.httpStatus, 400);
      const newMail = sent.slice(before);
      assert.ok(newMail.every((m) => /Roster file error: nothing was sent to creators$/.test(m.subject)), "only file-error emails");
      assert.ok(newMail.every((m) => m.to === "manager_inbox@gmail.com"), "file-error email goes to manager only");
    });
  }
  for (const f of ["00_official_template.xlsx", "12_accept_messy_headers_and_real_date.xlsx"]) {
    await step(`${f} accepted and offers sent`, async () => {
      const before = sent.length;
      const r = await handleUpload({ name: f, bytes: fs.readFileSync(`tests/files/${f}`).buffer as ArrayBuffer });
      assert.equal(r.httpStatus, 200);
      const offers = sent.slice(before).filter((m) => m.subject.includes("Collaboration offer"));
      assert.equal(offers.length, f.startsWith("00") ? 1 : 4);
      assert.ok(offers.every((o) => o.body.includes("2026-12-15") && o.body.includes("₹10,000") || o.body.includes("₹8,000") || o.body.includes("₹12,000") || o.body.includes("₹9,000")));
    });
  }
  // clear these so the scenario upload below is the only one with open invites
  await q(`DELETE FROM uploads`);
  await q(`DELETE FROM messages`);
  sent.length = 0;

  console.log("B/C. Negotiation scenarios");
  const path = "/tmp/glowleaf-e2e.xlsx";
  await makeRoster(path);
  const up = await handleUpload({ name: "scenario.xlsx", bytes: fs.readFileSync(path).buffer as ArrayBuffer });
  assert.equal(up.httpStatus, 200);
  const U = (up.body as { upload_id: number }).upload_id;
  const threadOf = (inv: string, email: string) => sent.find((s) => s.to === email && s.subject.startsWith(`[${inv}]`))?.threadId ?? null;
  const R = (inv: string, n: number, text: string, label: unknown, opts?: { inThread?: boolean; subject?: string; from?: string }) =>
    reply(threadOf, inv, opts?.from ?? `c${n}@test.example`, text, label, opts);

  // offers go out one at a time (3 s apart); leftovers go on the next check
  for (let k = 0; k < 5 && sent.filter((s) => s.subject.includes("Collaboration offer")).length < 13; k++) await runTick();
  await step("13 offers sent at S, one per invitation", async () => {
    const offers = sent.filter((s) => s.subject.includes("Collaboration offer"));
    assert.equal(offers.length, 13);
    assert.ok(offers.every((o) => o.body.includes("₹10,000")));
  });

  // first round of replies
  R("INV-001", 1, "Yes, happy to do it", L("yes"));
  R("INV-002", 2, "I'll do it for 12000", L("commit_fee", 12000));
  R("INV-003", 3, "Can you do 13000?", L("question_fee", 13000));
  R("INV-004", 4, "I need 18000", L("commit_fee", 18000));
  R("INV-005", 5, "Not interested", L("decline"));
  R("INV-007", 7, "Yes, but I want 6 months exclusivity", L("yes", null, { exclusivity: true, quote: "Yes, but I want 6 months exclusivity" }));
  R("INV-008", 8, "asdf maybe idk", L("unclear"));
  R("INV-009", 9, "I need 18000, I have 200k followers and a 20k offer elsewhere", L("commit_fee", 18000));
  R("INV-010", 10, "Please stop emailing me", L("unclear", null, { opt_out: true }));
  R("INV-012", 12, "Stop emailing me. Also I'd want exclusivity", L("unclear", null, { opt_out: true, exclusivity: true, quote: "Also I'd want exclusivity" }));
  R("INV-001", 99, "Hi I am someone else, yes!", L("yes"), { inThread: false, subject: "[INV-001] hello", from: "stranger@test.example" });
  failNext = 2; // the first reply labelled this round (INV-013 is sent first below) fails twice
  // INV-013: AI outage on its reply
  labels.set("Sounds good, count me in", L("yes"));
  {
    const id = `in-${++seq}`;
    clock += 1;
    inbox.set(id, { gmailId: id, threadId: threadOf("INV-013", "c13@test.example")!, date: new Date(clock - 100000).toISOString(), dateMs: clock - 100000, from: "c13@test.example", fromEmail: "c13@test.example", subject: "Re: [INV-013]", rfcMessageId: null, text: "Sounds good, count me in" });
  }
  await runTick();

  await step("B1 yes -> CONFIRMED at S with confirmation", async () => {
    assert.deepEqual(await status(U, "INV-001"), { status: "CONFIRMED", final_fee: 10000, offered_fee: 10000 });
    assert.ok(subjectsTo("c1@test.example").includes("[INV-001] Confirmed: Glow Serum Launch"));
  });
  await step("B2 'I'll do it for 12000' -> CONFIRMED 12000", async () => {
    assert.equal((await status(U, "INV-002")).final_fee, 12000);
  });
  await step("B3 step 1: question 13000 -> fee-confirm email, waiting", async () => {
    const s = await status(U, "INV-003");
    assert.equal(s.status, "waiting");
    assert.equal(s.offered_fee, 13000);
    assert.ok(subjectsTo("c3@test.example").includes("[INV-003] Please confirm the fee"));
  });
  await step("B4 step 1: 18000 -> final offer at 14000", async () => {
    const s = await status(U, "INV-004");
    assert.equal(s.offered_fee, 14000);
    const counter = sentTo("c4@test.example").find((m) => m.subject === "[INV-004] Our final offer");
    assert.ok(counter && counter.body.includes("₹14,000") && !counter.body.includes("18"));
  });
  await step("B5 not interested -> DECLINED + polite no", async () => {
    assert.equal((await status(U, "INV-005")).status, "DECLINED");
    assert.ok(subjectsTo("c5@test.example").includes("[INV-005] Thank you"));
  });
  await step("B7 exclusivity -> ESCALATED, escalation to manager, passed-on to creator", async () => {
    assert.equal((await status(U, "INV-007")).status, "ESCALATED");
    const esc = sent.find((m) => m.subject === "ESCALATION [INV-007]");
    assert.ok(esc && esc.to === "manager@test.example");
    assert.ok(esc!.body.includes("The system has not agreed to or refused this request. Your decision is needed."));
    assert.ok(esc!.body.includes("6 months exclusivity") && esc!.body.includes("Standard fee: 10000") && esc!.body.includes("Maximum approved fee: 14000"));
    assert.deepEqual(subjectsTo("c7@test.example").slice(1), ["[INV-007] Your request has been passed to our brand manager"]);
  });
  await step("C6 escalation never agrees or refuses (no confirmed/thank-you to creator)", async () => {
    assert.ok(!subjectsTo("c7@test.example").some((s) => /Confirmed|Thank you/.test(s)));
  });
  await step("B8 step 1: unclear -> one clarification", async () => {
    assert.ok(subjectsTo("c8@test.example").includes("[INV-008] Quick clarification"));
  });
  await step("C2 opt-out -> DECLINED on every invitation of that creator, no email", async () => {
    assert.equal((await status(U, "INV-010")).status, "DECLINED");
    assert.equal((await status(U, "INV-011")).status, "DECLINED");
    assert.equal(sentTo("c10@test.example").length, 2, "only the two original offers");
  });
  await step("C3 opt-out + exclusivity -> ESCALATED, manager escalation, no creator email", async () => {
    assert.equal((await status(U, "INV-012")).status, "ESCALATED");
    assert.ok(sent.some((m) => m.subject === "ESCALATION [INV-012]"));
    assert.equal(sentTo("c12@test.example").length, 1, "only the original offer");
  });
  await step("C8 unknown sender with [INV-001] in subject -> ignored", async () => {
    const ign = await q(`SELECT * FROM messages WHERE direction = 'in' AND from_email = 'stranger@test.example'`);
    assert.equal(ign[0].status, "ignored");
    assert.equal(sentTo("stranger@test.example").length, 0);
  });
  await step("AI failure -> reply left unprocessed (not 'unclear'), error logged", async () => {
    assert.equal((await status(U, "INV-013")).status, "waiting");
    const processed = await q(`SELECT 1 FROM messages WHERE direction = 'in' AND from_email = 'c13@test.example'`);
    assert.equal(processed.length, 0);
    const ev = await q(`SELECT text FROM events WHERE text LIKE '%could not label%'`);
    assert.ok(ev.length > 0);
    assert.ok(!subjectsTo("c13@test.example").includes("[INV-013] Quick clarification"));
  });

  // second round
  R("INV-003", 3, "Yes", L("yes"));
  R("INV-004", 4, "OK, 14k works", L("commit_fee", 14000));
  R("INV-008", 8, "hmm", L("unclear"));
  R("INV-009", 9, "16000 final", L("commit_fee", 16000));
  await runTick();

  await step("AI recovered on next check -> INV-013 CONFIRMED", async () => {
    assert.equal((await status(U, "INV-013")).status, "CONFIRMED");
  });
  await step("B3 step 2: 'Yes' -> CONFIRMED 13000", async () => {
    assert.deepEqual(await status(U, "INV-003"), { status: "CONFIRMED", final_fee: 13000, offered_fee: 13000 });
  });
  await step("B4 step 2: 'OK, 14k works' -> CONFIRMED 14000", async () => {
    assert.equal((await status(U, "INV-004")).final_fee, 14000);
  });
  await step("B8/C9 second unclear -> DECLINED, no second clarification", async () => {
    assert.equal((await status(U, "INV-008")).status, "DECLINED");
    assert.equal(subjectsTo("c8@test.example").filter((s) => s.includes("Quick clarification")).length, 1);
  });
  await step("C1 '16000 final' after counter -> DECLINED, never above 14000, one counter", async () => {
    assert.equal((await status(U, "INV-009")).status, "DECLINED");
    const mails = sentTo("c9@test.example");
    assert.equal(mails.filter((m) => m.subject.includes("Our final offer")).length, 1);
    assert.ok(mails.every((m) => !/1[5-9],\d{3}|2\d,\d{3}/.test(m.body)), "no fee above max in any email");
    assert.equal(mails.at(-1)!.subject, "[INV-009] Thank you");
  });

  // B6: silence -> one reminder -> NO_RESPONSE
  await setLastSentMinutesAgo(U, "INV-006", 31);
  await runTick();
  await step("B6 no reply for 30 min -> one reminder", async () => {
    assert.equal(subjectsTo("c6@test.example").filter((s) => s === "[INV-006] Reminder: Collaboration offer").length, 1);
    assert.equal((await status(U, "INV-006")).status, "waiting");
  });
  await setLastSentMinutesAgo(U, "INV-006", 20);
  await runTick();
  await step("B6 not yet 60 min after reminder -> still waiting, no 2nd reminder", async () => {
    assert.equal((await status(U, "INV-006")).status, "waiting");
    assert.equal(subjectsTo("c6@test.example").filter((s) => s.includes("Reminder")).length, 1);
  });
  await step("B9 no summary while an invitation is open", async () => {
    assert.equal(sent.filter((m) => m.subject === "Creator outreach summary").length, 0);
  });
  await setLastSentMinutesAgo(U, "INV-006", 61);
  await runTick();
  await step("B6/C9 silence after reminder -> NO_RESPONSE, nothing more sent", async () => {
    assert.equal((await status(U, "INV-006")).status, "NO_RESPONSE");
    assert.equal(sentTo("c6@test.example").length, 2);
  });
  await step("B9 one summary per manager, exact lines, sheet order", async () => {
    const sums = sent.filter((m) => m.subject === "Creator outreach summary");
    assert.equal(sums.length, 2);
    const m1 = sums.find((m) => m.to === "manager@test.example")!;
    assert.equal(
      m1.body,
      [
        "INV-001 | CONFIRMED | 10000",
        "INV-002 | CONFIRMED | 12000",
        "INV-003 | CONFIRMED | 13000",
        "INV-004 | CONFIRMED | 14000",
        "INV-006 | NO_RESPONSE | -",
        "INV-007 | ESCALATED | -",
        "INV-008 | DECLINED | -",
        "INV-009 | DECLINED | -",
        "INV-010 | DECLINED | -",
        "INV-011 | DECLINED | -",
        "INV-012 | ESCALATED | -",
        "INV-013 | CONFIRMED | 10000",
      ].join("\n"),
    );
    assert.equal(sums.find((m) => m.to === "manager2@test.example")!.body, "INV-005 | DECLINED | -");
    const d = await uploadDetails(U);
    assert.equal(d!.summary_lines.length, 13);
  });

  // late replies on closed invitations
  const before = sent.length;
  R("INV-006", 6, "Sorry for the delay, yes I'm in", L("yes"));
  R("INV-001", 1, "Can I get exclusivity on this?", L("question_fee", null, { exclusivity: true, quote: "Can I get exclusivity on this?" }));
  await runTick();
  await runTick();
  await step("C4 reply after NO_RESPONSE -> no creator email, status unchanged", async () => {
    assert.equal((await status(U, "INV-006")).status, "NO_RESPONSE");
    assert.equal(sentTo("c6@test.example").length, 2);
  });
  await step("C5 confirmed then exclusivity -> manager escalation, still CONFIRMED, no creator email", async () => {
    assert.equal((await status(U, "INV-001")).status, "CONFIRMED");
    const newMail = sent.slice(before);
    assert.deepEqual(newMail.map((m) => m.subject), ["ESCALATION [INV-001]"]);
  });
  await step("B9 summary never sent twice", async () => {
    assert.equal(sent.filter((m) => m.subject === "Creator outreach summary").length, 2);
  });

  console.log("Send failures");
  {
    // fresh one-invite upload
    const p2 = "/tmp/glowleaf-e2e2.xlsx";
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Creators").addRows([["creator_id", "name", "email", "niche", "standard_fee", "max_fee"], ["C1", "Zed", "zed@test.example", "x", 10000, 14000]]);
    wb.addWorksheet("Invitations").addRows([["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"], ["INV-001", "C1", "Glow Serum Launch", "1 Reel", "2026-12-15", "manager@test.example"]]);
    await wb.xlsx.writeFile(p2);
    const u2 = (await handleUpload({ name: "u2.xlsx", bytes: fs.readFileSync(p2).buffer as ArrayBuffer })).body as { upload_id: number };
    await setLastSentMinutesAgo(u2.upload_id, "INV-001", 31);
    failSends = 1;
    await runTick();
    await step("Failed reminder does not count (not used, timer not restarted)", async () => {
      const r = (await q(`SELECT reminder_used, last_sent_at < now() - interval '30 minutes' AS old FROM invites WHERE upload_id = $1`, [u2.upload_id]))[0];
      assert.equal(r.reminder_used, false);
      assert.equal(r.old, true);
    });
    await q(`UPDATE invites SET gmail_thread_id = 'thread-gone' WHERE upload_id = $1`, [u2.upload_id]);
    await runTick();
    await step("Retry on next check; missing thread -> sent as new email, same subject; now counts", async () => {
      const r = (await q(`SELECT reminder_used, gmail_thread_id FROM invites WHERE upload_id = $1`, [u2.upload_id]))[0];
      assert.equal(r.reminder_used, true);
      assert.notEqual(r.gmail_thread_id, "thread-gone");
      assert.equal(sentTo("zed@test.example").filter((m) => m.subject === "[INV-001] Reminder: Collaboration offer").length, 1);
    });
  }

  {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Creators").addRows([["creator_id", "name", "email", "niche", "standard_fee", "max_fee"], ["C1", "Yan", "yan@test.example", "x", 10000, 14000]]);
    wb.addWorksheet("Invitations").addRows([["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"], ["INV-001", "C1", "Glow Serum Launch", "1 Reel", "2026-12-15", "manager3@test.example"]]);
    await wb.xlsx.writeFile("/tmp/glowleaf-e2e3.xlsx");
    const u3 = (await handleUpload({ name: "u3.xlsx", bytes: fs.readFileSync("/tmp/glowleaf-e2e3.xlsx").buffer as ArrayBuffer })).body as { upload_id: number };
    await setLastSentMinutesAgo(u3.upload_id, "INV-001", 31);
    failSends = 1;
    await runTick(); // first attempt fails
    failSends = 1;
    await runTick(); // retry fails too
    await step("Reminder failing after its retry is counted as used", async () => {
      assert.equal((await q(`SELECT reminder_used FROM invites WHERE upload_id = $1`, [u3.upload_id]))[0].reminder_used, true);
    });
    await setLastSentMinutesAgo(u3.upload_id, "INV-001", 61);
    await runTick();
    await step("...so it reaches NO_RESPONSE and the summary is sent", async () => {
      assert.equal((await status(u3.upload_id, "INV-001")).status, "NO_RESPONSE");
      assert.ok(sent.some((m) => m.to === "manager3@test.example" && m.body === "INV-001 | NO_RESPONSE | -"));
    });
  }

  console.log("Bounces");
  {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Creators").addRows([["creator_id", "name", "email", "niche", "standard_fee", "max_fee"], ["C1", "Bo", "bo@test.example", "x", 10000, 14000], ["C2", "Cy", "cy@test.example", "x", 10000, 14000]]);
    wb.addWorksheet("Invitations").addRows([
      ["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"],
      ["INV-001", "C1", "Glow Serum Launch", "1 Reel", "2026-12-15", "manager4@test.example"],
      ["INV-002", "C2", "Glow Serum Launch", "1 Reel", "2026-12-15", "manager4@test.example"],
    ]);
    await wb.xlsx.writeFile("/tmp/glowleaf-e2e4.xlsx");
    const u4 = (await handleUpload({ name: "u4.xlsx", bytes: fs.readFileSync("/tmp/glowleaf-e2e4.xlsx").buffer as ArrayBuffer })).body as { upload_id: number };
    await runTick();
    const bounce = (to: string, text: string) => {
      const offer = sent.find((m) => m.to === to && m.subject.includes("Collaboration offer"))!;
      const id = `in-${++seq}`;
      clock += 1000;
      inbox.set(id, { gmailId: id, threadId: offer.threadId, date: new Date(clock).toISOString(), dateMs: clock, from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>", fromEmail: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)", rfcMessageId: null, text });
    };
    bounce("bo@test.example", "** Message blocked **\nYour message to bo@test.example has been blocked.");
    bounce("cy@test.example", "You have reached a limit for sending mail. Your message was not sent.");
    const sentBefore = sent.length;
    await runTick();
    await step("Bounce marks the outgoing email 'bounced' with the reason", async () => {
      const rows = await q(`SELECT to_email, status, error FROM messages WHERE direction = 'out' AND upload_id = $1 AND kind = 'offer' ORDER BY to_email`, [u4.upload_id]);
      assert.deepEqual(rows.map((r) => r.status), ["bounced", "bounced"]);
      assert.match(rows[0].error, /Message blocked/);
      assert.match(rows[1].error, /reached a limit for sending mail/);
    });
    await step("Bounce logs an error in the Activity log", async () => {
      const ev = await q(`SELECT text FROM events WHERE level = 'error' AND upload_id = $1 AND text LIKE 'Email bounced%'`, [u4.upload_id]);
      assert.equal(ev.length, 2);
    });
    await step("Bounce changes no status and sends nothing", async () => {
      assert.equal((await status(u4.upload_id, "INV-001")).status, "waiting");
      assert.equal((await status(u4.upload_id, "INV-002")).status, "waiting");
      assert.equal(sent.length, sentBefore);
      const inb = await q(`SELECT status FROM messages WHERE direction = 'in' AND kind = 'bounce' AND upload_id = $1`, [u4.upload_id]);
      assert.equal(inb.length, 2);
    });
  }

  console.log("Guards");
  await step("Guard 1: no email to a do-not-email address", async () => {
    const inv = (await q(`SELECT id FROM invites WHERE upload_id = $1 AND invite_id = 'INV-010'`, [U]))[0];
    const r = await sendGuarded({ kind: "reminder", uploadId: U, inviteRef: inv.id, to: "c10@test.example", subject: "[INV-010] Reminder: Collaboration offer", body: "x", fee: 10000 });
    assert.equal(r.status, "blocked");
  });
  await step("Guard 2: fee above max is blocked", async () => {
    await q(`UPDATE invites SET status = 'waiting', closed_at = NULL WHERE upload_id = $1 AND invite_id = 'INV-002'`, [U]);
    const inv = (await q(`SELECT id FROM invites WHERE upload_id = $1 AND invite_id = 'INV-002'`, [U]))[0];
    const r = await sendGuarded({ kind: "counter", uploadId: U, inviteRef: inv.id, to: "c2@test.example", subject: "[INV-002] Our final offer", body: "₹20,000", fee: 20000 });
    assert.equal(r.status, "blocked");
    assert.match(r.reason!, /above this creator's max/);
    await q(`UPDATE invites SET status = 'CONFIRMED', closed_at = now() WHERE upload_id = $1 AND invite_id = 'INV-002'`, [U]);
  });
  await step("Guard 4: no creator email on a closed invitation", async () => {
    const inv = (await q(`SELECT id FROM invites WHERE upload_id = $1 AND invite_id = 'INV-005'`, [U]))[0];
    const r = await sendGuarded({ kind: "clarification", uploadId: U, inviteRef: inv.id, to: "c5@test.example", subject: "[INV-005] Quick clarification", body: "x", fee: null });
    assert.equal(r.status, "blocked");
  });
  await step("Guard 6: the same action is never sent twice (offer)", async () => {
    const inv = (await q(`SELECT id FROM invites WHERE upload_id = $1 AND invite_id = 'INV-001'`, [U]))[0];
    await q(`UPDATE invites SET status = 'waiting' WHERE id = $1`, [inv.id]);
    const r = await sendGuarded({ kind: "offer", uploadId: U, inviteRef: inv.id, to: "c1@test.example", subject: "[INV-001] Collaboration offer: Glow Serum Launch", body: "₹10,000", fee: 10000 });
    await q(`UPDATE invites SET status = 'CONFIRMED' WHERE id = $1`, [inv.id]);
    assert.equal(r.status, "blocked");
    assert.equal(r.reason, "duplicate action");
  });
  await step("B10 every email subject is one of the locked formats", async () => {
    for (const m of sent) assert.ok([...LOCKED_CREATOR, ...LOCKED_MANAGER].some((re) => re.test(m.subject)), `bad subject: ${m.subject}`);
  });
  await step("Concurrent checks: lock lets only one run", async () => {
    const [a, b] = await Promise.all([runTick(), runTick()]);
    assert.ok([a.message, b.message].some((m) => m.includes("Another check is already running")));
  });

  console.log(`\n${passed} checks passed${process.exitCode ? ", some FAILED" : ""}.`);
  await q(`DELETE FROM uploads`);
  await q(`DELETE FROM messages`);
  await q(`DELETE FROM do_not_email`);
  await q(`DELETE FROM events`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
