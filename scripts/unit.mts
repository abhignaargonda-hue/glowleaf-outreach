import assert from "node:assert/strict";
import { stripQuoted } from "../src/lib/text";
import { checkDraft, amountsIn } from "../src/lib/ai";
import { decide, validateLabel, type InviteState } from "../src/lib/rules";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("  ok  ", name); };

t("strip 'On … wrote:' and > lines", () => {
  assert.equal(stripQuoted("Yes please\n\nOn Mon, 1 Dec 2026 at 10:00 Glowleaf <a@b.com> wrote:\n> offer text\n> more"), "Yes please");
  assert.equal(stripQuoted("Sure\nOn Mon, 1 Dec 2026, Glowleaf <a@b.com>\nwrote:\n> x"), "Sure");
  assert.equal(stripQuoted("ok\n> quoted\nthanks"), "ok\nthanks");
});
t("draft amounts", () => {
  assert.deepEqual(amountsIn("We offer ₹12,000 for 1 Reel and 2 Stories by 2026-12-15."), [12000]);
  assert.deepEqual(amountsIn("Rs 14000 or 14k"), [14000, 14000]);
  assert.deepEqual(amountsIn("Deadline 15 December 2026"), []);
});
t("draft checks", () => {
  assert.equal(checkDraft("Hi, we offer ₹12,000.", 12000), null);
  assert.match(checkDraft("Hi, we offer ₹13,000.", 12000)!, /differs/);
  assert.match(checkDraft("Thanks, we can't go ahead. ₹10,000", null)!, /none is allowed/);
  assert.match(checkDraft("Exclusivity is fine. ₹12,000", 12000)!, /exclusivity/);
  assert.match(checkDraft("x".repeat(1200), null)!, /1,200/);
});
const S: InviteState = { status: "waiting", offered: 10000, S: 10000, M: 14000, counter_used: false, clarification_used: false, fee_confirm_used: false, deliverables: "1 Reel and 2 Stories" };
const L = (intent: string, fee: number | null = null, x: Record<string, boolean> = {}) => validateLabel({ opt_out: !!x.opt_out, rights_request: { exclusivity: !!x.ex, ad_usage: !!x.ad, quote: "" }, intent, fee })!;
t("row 5 includes X below S", () => { const d = decide(S, L("commit_fee", 8000)); assert.equal(d.row, "5"); assert.equal(d.finalFee, 8000); });
t("row 6b: second fee question -> clarification (separate allowance)", () => { const d = decide({ ...S, fee_confirm_used: true }, L("question_fee", 12000)); assert.equal(d.row, "6b->9"); });
t("row 6b with clarification used -> declined", () => { const d = decide({ ...S, fee_confirm_used: true, clarification_used: true }, L("question_fee", 12000)); assert.equal(d.newStatus, "DECLINED"); });
t("question above max -> counter", () => { const d = decide(S, L("question_fee", 15000)); assert.equal(d.row, "7"); assert.equal(d.emailFee, 14000); });
t("yes naming the offered fee = row 4", () => { assert.equal(decide({ ...S, offered: 14000, counter_used: true }, L("yes", 14000)).row, "4"); });
t("yes naming a different fee -> treated as commitment", () => { assert.equal(decide(S, L("yes", 12000)).row, "5"); });
t("ad rights already in deliverables -> no escalation", () => { assert.notEqual(decide({ ...S, deliverables: "1 Reel, usage rights for ads 3 months" }, L("yes", null, { ad: true })).row, "2"); });
t("ad rights not in brief -> row 2", () => { assert.equal(decide(S, L("yes", null, { ad: true })).row, "2"); });
t("opt-out + commit 12000 -> CONFIRMED 12000, no email", () => { const d = decide(S, L("commit_fee", 12000, { opt_out: true })); assert.equal(d.newStatus, "CONFIRMED"); assert.equal(d.finalFee, 12000); assert.equal(d.creatorEmail, null); });
t("opt-out + 18000 -> DECLINED", () => { assert.equal(decide(S, L("commit_fee", 18000, { opt_out: true })).newStatus, "DECLINED"); });
t("validateLabel rejects bad shapes", () => {
  assert.equal(validateLabel({ intent: "yes" }), null);
  assert.equal(validateLabel({ opt_out: false, rights_request: { exclusivity: false, ad_usage: false, quote: "" }, intent: "maybe", fee: null }), null);
  assert.equal(validateLabel({ opt_out: false, rights_request: { exclusivity: false, ad_usage: false, quote: "" }, intent: "yes", fee: "12000" }), null);
});
console.log(`${n} unit checks passed`);
