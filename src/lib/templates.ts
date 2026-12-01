/** Fixed email templates. Subjects are locked by section 3.8; bodies are plain text. */

export type CreatorKind = "offer" | "reminder" | "clarification" | "fee_confirm" | "counter" | "confirmed" | "polite_no" | "passed_on";

export const rupees = (n: number) => "₹" + n.toLocaleString("en-IN");

export type InviteCtx = {
  invite_id: string;
  creator_name: string;
  campaign: string;
  deliverables: string;
  post_deadline: string;
};

export function creatorSubject(kind: CreatorKind, inv: Pick<InviteCtx, "invite_id" | "campaign">): string {
  const p = `[${inv.invite_id}]`;
  switch (kind) {
    case "offer":
      return `${p} Collaboration offer: ${inv.campaign}`;
    case "reminder":
      return `${p} Reminder: Collaboration offer`;
    case "clarification":
      return `${p} Quick clarification`;
    case "fee_confirm":
      return `${p} Please confirm the fee`;
    case "counter":
      return `${p} Our final offer`;
    case "confirmed":
      return `${p} Confirmed: ${inv.campaign}`;
    case "polite_no":
      return `${p} Thank you`;
    case "passed_on":
      return `${p} Your request has been passed to our brand manager`;
  }
}

const firstName = (name: string) => (name || "there").trim().split(/\s+/)[0] || "there";
const SIGN = "\n\nWarm regards,\nGlowleaf Partnerships";

/** Which kinds carry a fee in the body (and therefore must pass the fee-cap guard). */
export function kindHasFee(kind: CreatorKind): boolean {
  return kind === "offer" || kind === "reminder" || kind === "fee_confirm" || kind === "counter" || kind === "confirmed";
}

export function creatorTemplate(kind: CreatorKind, inv: InviteCtx, fee: number | null): string {
  const hi = `Hi ${firstName(inv.creator_name)},\n\n`;
  const details = `Campaign: ${inv.campaign}\nDeliverables: ${inv.deliverables}\nPosting deadline: ${inv.post_deadline}`;
  const f = fee !== null ? rupees(fee) : "";
  switch (kind) {
    case "offer":
      return (
        hi +
        `We'd love to work with you on a Glowleaf campaign.\n\n${details}\nFee: ${f}\n\n` +
        `Just reply to this email to let us know if you're in.` +
        SIGN
      );
    case "reminder":
      return (
        hi +
        `Just checking in on our collaboration offer.\n\n${details}\nFee: ${f}\n\n` +
        `Please reply to this email to let us know if you'd like to take part.` +
        SIGN
      );
    case "clarification":
      return (
        hi +
        `Thanks for getting back to us. We weren't quite sure what you meant.\n\n` +
        `Could you reply with a clear yes or no on the offer, or tell us the fee you'd like?\n\n${details}` +
        SIGN
      );
    case "fee_confirm":
      return (
        hi +
        `We can do ${f} for this campaign.\n\n${details}\nFee: ${f}\n\n` +
        `Please reply to confirm you're happy to go ahead at ${f}.` +
        SIGN
      );
    case "counter":
      return (
        hi +
        `Thank you for your reply. The most we can offer for this campaign is ${f}.\n\n${details}\nFee: ${f}\n\n` +
        `Please reply to let us know if you'd like to go ahead at ${f}.` +
        SIGN
      );
    case "confirmed":
      return (
        hi +
        `Wonderful, you're confirmed!\n\n${details}\nAgreed fee: ${f}\n\n` +
        `Our team will be in touch with the next steps.` +
        SIGN
      );
    case "polite_no":
      return hi + `Thank you for your time and for considering this collaboration. We won't be able to take this one forward, but we hope to work with you in the future.` + SIGN;
    case "passed_on":
      return (
        hi +
        `Thank you for your reply. Your request has been passed to our brand manager, who will get back to you.` +
        SIGN
      );
  }
}

/* ---------------- Manager emails (always fixed templates) ---------------- */

export const escalationSubject = (inviteId: string) => `ESCALATION [${inviteId}]`;
export const SUMMARY_SUBJECT = "Creator outreach summary";

export type EscalationCtx = {
  invite_id: string;
  creator_name: string;
  creator_email: string;
  campaign: string;
  deliverables: string;
  request: string; // what the creator asked for
  quote: string; // the relevant sentence
  fee_asked: number | null;
  standard_fee: number;
  max_fee: number;
  current_status: string;
};

export function escalationBody(c: EscalationCtx): string {
  const lines = [
    `Invitation: ${c.invite_id}`,
    `Creator: ${c.creator_name} (${c.creator_email})`,
    `Campaign: ${c.campaign}`,
    `Deliverables: ${c.deliverables}`,
    `Creator asked for: ${c.request}`,
    `Creator's words: "${c.quote}"`,
    `Fee asked: ${c.fee_asked !== null ? c.fee_asked : "none"}`,
    `Standard fee: ${c.standard_fee}`,
    `Maximum approved fee: ${c.max_fee}`,
    `Current status: ${c.current_status}`,
  ];
  if (c.fee_asked !== null && c.fee_asked > c.max_fee) lines.push(`WARNING: the fee asked (${c.fee_asked}) is above the maximum approved fee (${c.max_fee}).`);
  lines.push("", "The system has not agreed to or refused this request. Your decision is needed.");
  return lines.join("\n");
}

export function fileErrorBody(filename: string, errors: { message: string; sheet: string | null; row: number | null }[]): string {
  return [
    `The roster file${filename ? ` "${filename}"` : ""} could not be used. Nothing was sent to creators.`,
    "",
    "Problems found:",
    ...errors.map((e) => `- ${e.message}`),
    "",
    "Please fix the file and upload it again.",
  ].join("\n");
}
