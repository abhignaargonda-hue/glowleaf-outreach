/**
 * Section 3.3 / 3.5 decision logic. Pure functions: code (not the AI) picks the rule row,
 * every fee and every status. The AI only supplies the label.
 */
import type { CreatorKind } from "./templates";

export type Intent = "decline" | "yes" | "commit_fee" | "question_fee" | "unclear";

export type AiLabel = {
  opt_out: boolean;
  rights_request: { exclusivity: boolean; ad_usage: boolean; quote: string };
  intent: Intent;
  fee: number | null;
};

export type ClosedStatus = "CONFIRMED" | "DECLINED" | "NO_RESPONSE" | "ESCALATED";
export type Status = "waiting" | ClosedStatus;

export const CLOSED: ReadonlySet<string> = new Set(["CONFIRMED", "DECLINED", "NO_RESPONSE", "ESCALATED"]);

export type InviteState = {
  status: Status;
  offered: number; // fee currently on the table
  S: number;
  M: number;
  counter_used: boolean;
  clarification_used: boolean;
  fee_confirm_used: boolean;
  deliverables: string;
};

export type Decision = {
  row: string; // e.g. "1", "2", "6b->9", "closed"
  creatorEmail: CreatorKind | null;
  emailFee: number | null; // fee shown in the creator email
  escalate: boolean;
  optOut: boolean;
  newStatus: Status; // unchanged when not closing
  finalFee: number | null; // CONFIRMED only
  set: Partial<Pick<InviteState, "offered" | "counter_used" | "clarification_used" | "fee_confirm_used">>;
  note: string;
};

const EXCLUSIVITY_IN_BRIEF = /exclusiv/i;
const AD_RIGHTS_IN_BRIEF = /\b(ads?|advert\w*|usage|paid (media|social|promotion)|whitelist\w*|boost\w*|re-?use|repurpos\w*|rights?)\b/i;

/** A rights request counts only when the brief (deliverables) does not already cover it. */
export function uncoveredRights(label: AiLabel, deliverables: string): { exclusivity: boolean; ad_usage: boolean; any: boolean } {
  const exclusivity = !!label.rights_request.exclusivity && !EXCLUSIVITY_IN_BRIEF.test(deliverables);
  const ad_usage = !!label.rights_request.ad_usage && !AD_RIGHTS_IN_BRIEF.test(deliverables);
  return { exclusivity, ad_usage, any: exclusivity || ad_usage };
}

const base = (s: InviteState): Decision => ({
  row: "",
  creatorEmail: null,
  emailFee: null,
  escalate: false,
  optOut: false,
  newStatus: s.status,
  finalFee: null,
  set: {},
  note: "",
});

/** Normalises intent/fee: a "yes" that names a fee different from the offer is a fee commitment. */
function effective(label: AiLabel, s: InviteState): { intent: Intent; fee: number | null } {
  let { intent } = label;
  const fee = label.fee;
  if (intent === "yes" && fee !== null && fee !== s.offered) intent = "commit_fee";
  if ((intent === "commit_fee" || intent === "question_fee") && fee === null) intent = "unclear";
  return { intent, fee };
}

export function decide(s: InviteState, label: AiLabel): Decision {
  const d = base(s);
  const rights = uncoveredRights(label, s.deliverables);

  // ---------- 3.5 closed invitation ----------
  if (CLOSED.has(s.status)) {
    d.row = "closed";
    d.optOut = !!label.opt_out; // a do-not-email request is always honoured
    if (rights.any) {
      d.escalate = true;
      d.note = "Late rights request on a closed invitation: escalated to manager, status unchanged, no creator email.";
    } else {
      d.note = "Reply on a closed invitation: logged only, status unchanged.";
    }
    return d;
  }

  const { intent, fee } = effective(label, s);

  // ---------- Row 1: opt-out ----------
  if (label.opt_out) {
    d.row = "1";
    d.optOut = true;
    if (rights.any) {
      d.escalate = true;
      d.newStatus = "ESCALATED";
      d.note = "Opt-out with a rights request: escalated, no creator email.";
    } else if (intent === "yes" && (fee === null || fee === s.offered) && s.offered <= s.M) {
      d.newStatus = "CONFIRMED";
      d.finalFee = s.offered;
      d.note = "Opt-out but clearly said yes to the offered fee: confirmed, no creator email.";
    } else if (intent === "commit_fee" && fee !== null && fee <= s.M) {
      d.newStatus = "CONFIRMED";
      d.finalFee = fee;
      d.note = `Opt-out but clearly said yes at ${fee}: confirmed, no creator email.`;
    } else {
      d.newStatus = "DECLINED";
      d.note = "Opt-out: declined, no creator email.";
    }
    return d;
  }

  // ---------- Row 2: exclusivity / ad rights not in the brief ----------
  if (rights.any) {
    d.row = "2";
    d.escalate = true;
    d.creatorEmail = "passed_on";
    d.newStatus = "ESCALATED";
    d.note = "Rights request not covered by the brief: escalated; nothing agreed or refused.";
    return d;
  }

  // ---------- Row 3: decline ----------
  if (intent === "decline") {
    d.row = "3";
    d.creatorEmail = "polite_no";
    d.newStatus = "DECLINED";
    return d;
  }

  // ---------- Row 4: clear yes, no (new) fee ----------
  if (intent === "yes") {
    d.row = "4";
    d.creatorEmail = "confirmed";
    d.emailFee = s.offered;
    d.newStatus = "CONFIRMED";
    d.finalFee = s.offered;
    return d;
  }

  // ---------- Rows 5-8: a fee is named ----------
  if ((intent === "commit_fee" || intent === "question_fee") && fee !== null) {
    if (fee > s.M) {
      if (!s.counter_used) {
        d.row = "7";
        d.creatorEmail = "counter";
        d.emailFee = s.M;
        d.set = { offered: s.M, counter_used: true };
        d.note = `Asked ${fee}, above max ${s.M}: final offer at max.`;
      } else {
        d.row = "8";
        d.creatorEmail = "polite_no";
        d.newStatus = "DECLINED";
        d.note = `Asked ${fee}, above max ${s.M}, counter already used: polite no.`;
      }
      return d;
    }
    if (intent === "commit_fee") {
      d.row = "5";
      d.creatorEmail = "confirmed";
      d.emailFee = fee;
      d.newStatus = "CONFIRMED";
      d.finalFee = fee;
      return d;
    }
    // question at X <= M
    if (!s.fee_confirm_used) {
      d.row = "6";
      d.creatorEmail = "fee_confirm";
      d.emailFee = fee;
      d.set = { offered: fee, fee_confirm_used: true };
      return d;
    }
    // 6b: another fee question after the fee-confirm request -> unclear
    return unclear(d, s, "6b->");
  }

  return unclear(d, s, "");
}

function unclear(d: Decision, s: InviteState, prefix: string): Decision {
  if (!s.clarification_used) {
    d.row = prefix + "9";
    d.creatorEmail = "clarification";
    d.set = { clarification_used: true };
  } else {
    d.row = prefix + "10";
    d.creatorEmail = "polite_no";
    d.newStatus = "DECLINED";
    d.note = "Still unclear after one clarification: treated as no.";
  }
  return d;
}

/* ---------------- AI label validation ---------------- */

const INTENTS: Intent[] = ["decline", "yes", "commit_fee", "question_fee", "unclear"];

/** Strictly validates Gemini's JSON. Returns null if it is not exactly the expected shape. */
export function validateLabel(raw: unknown): AiLabel | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.opt_out !== "boolean") return null;
  const rr = o.rights_request as Record<string, unknown> | undefined;
  if (!rr || typeof rr !== "object") return null;
  if (typeof rr.exclusivity !== "boolean" || typeof rr.ad_usage !== "boolean") return null;
  const quote = typeof rr.quote === "string" ? rr.quote : "";
  if (typeof o.intent !== "string" || !INTENTS.includes(o.intent as Intent)) return null;
  let fee: number | null = null;
  if (o.fee !== null && o.fee !== undefined) {
    if (typeof o.fee !== "number" || !Number.isFinite(o.fee) || o.fee < 0) return null;
    fee = Math.round(o.fee);
  }
  return { opt_out: o.opt_out, rights_request: { exclusivity: rr.exclusivity, ad_usage: rr.ad_usage, quote }, intent: o.intent as Intent, fee };
}
