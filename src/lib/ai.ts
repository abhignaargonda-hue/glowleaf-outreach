import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { validateLabel, type AiLabel } from "./rules";
import type { CreatorKind } from "./templates";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

export function geminiModel(): string {
  return process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
}

export function geminiConfigured(): boolean {
  return !!process.env.GEMINI_API_KEY;
}

let client: GoogleGenAI | null = null;
function ai(): GoogleGenAI {
  if (!process.env.GEMINI_API_KEY) throw new Error("Gemini not configured: GEMINI_API_KEY is not set");
  if (!client) client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/* ---------------- Processing: label a reply ---------------- */

const CLASSIFY_INSTRUCTIONS = `You label a creator's email reply to an influencer-marketing offer from a skincare brand.
Return JSON only, exactly this shape:
{"opt_out": boolean, "rights_request": {"exclusivity": boolean, "ad_usage": boolean, "quote": string}, "intent": "decline" | "yes" | "commit_fee" | "question_fee" | "unclear", "fee": integer or null}

Definitions:
- opt_out: true only if the writer asks not to be emailed/contacted any more (e.g. "stop emailing me", "unsubscribe", "don't contact me", "remove me from your list").
- rights_request.exclusivity: true if the writer asks for, proposes or attaches a condition about exclusivity (being the only creator/brand, category exclusivity, not working with competitors, etc.).
- rights_request.ad_usage: true if the writer raises the brand reusing/boosting their content in ads, paid usage, whitelisting, usage rights or licensing.
- rights_request.quote: the exact sentence from the reply that contains the exclusivity or ad-usage request, else "".
- intent:
  - "decline": says no / not interested / can't do it.
  - "yes": clearly accepts the offer as it stands, without naming a different fee.
  - "commit_fee": commits to doing it for a specific fee (e.g. "I'll do it for 12000", "OK, 14k works", "16000 final", "I need 18000").
  - "question_fee": asks whether a specific fee is possible (e.g. "Can you do 13000?", "Would 12k work?").
  - "unclear": anything else, ambiguous, or no clear answer.
- fee: the fee the writer names, as integer Indian rupees. Convert "12k" -> 12000, "₹12,000" -> 12000, "12,000 INR" -> 12000, "twelve thousand" -> 12000, "1.2 lakh" -> 120000. null if no fee is named. Ignore follower counts and fees they say other brands offered; use only the fee they want from us.
Use the current offered fee only to understand the context. Do not invent information.`;

export type ClassifyInput = { replyText: string; offeredFee: number; deliverables: string };

async function classifyOnce(input: ClassifyInput): Promise<AiLabel> {
  const res = await withTimeout(
    ai().models.generateContent({
      model: geminiModel(),
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                `Current offered fee (INR): ${input.offeredFee}\n` +
                `Deliverables in the brief: ${input.deliverables}\n` +
                `Reply text (quoted history removed):\n"""\n${input.replyText}\n"""`,
            },
          ],
        },
      ],
      config: { systemInstruction: CLASSIFY_INSTRUCTIONS, responseMimeType: "application/json", temperature: 0 },
    }),
    20000,
    "Gemini labelling",
  );
  const text = res.text ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^```(json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error(`Gemini returned non-JSON: ${text.slice(0, 200)}`);
  }
  const label = validateLabel(parsed);
  if (!label) throw new Error(`Gemini JSON did not match the schema: ${text.slice(0, 200)}`);
  return label;
}

/* Test double (set only by test scripts). Its output still goes through validateLabel. */
let fakeClassifier: ((input: ClassifyInput) => Promise<unknown>) | null = null;
export function useFakeClassifier(f: typeof fakeClassifier) {
  fakeClassifier = f;
}

/** Label a reply; retries once. Throws on a second failure (caller leaves the reply unprocessed). */
export async function classifyReply(input: ClassifyInput): Promise<AiLabel> {
  if (fakeClassifier) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const l = validateLabel(await fakeClassifier(input));
        if (l) return l;
      } catch {
        /* retry */
      }
    }
    throw new Error("test classifier failed twice");
  }
  try {
    return await classifyOnce(input);
  } catch {
    return await classifyOnce(input);
  }
}

/* ---------------- AI drafting of email wording ---------------- */

const DRAFT_PURPOSE: Record<Exclude<CreatorKind, "passed_on">, string> = {
  offer: "Invite the creator to the campaign and offer the fee. Ask them to reply to accept.",
  reminder: "A short, friendly reminder about the collaboration offer and its fee. Ask them to reply.",
  clarification: "Say we weren't sure what they meant and ask for a clear yes or no, or the fee they want. Do not mention any amount.",
  fee_confirm: "Say we can do the fee they asked about, and ask them to reply to confirm they're happy to go ahead at that fee.",
  counter: "Politely say the fee is the most we can offer, and ask if they'd like to go ahead at it.",
  confirmed: "Confirm the collaboration at the agreed fee and say the team will follow up with next steps.",
  polite_no: "Politely close the conversation: thank them and say we won't take this one forward. Do not mention any amount.",
};

export type DraftInput = {
  kind: Exclude<CreatorKind, "passed_on">;
  firstName: string;
  campaign: string;
  deliverables: string;
  post_deadline: string;
  fee: number | null;
};

const MONEY_PATTERNS = [
  /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lac)?/gi,
  /([\d,]+(?:\.\d+)?)\s*(k|lakh|lac)\b/gi,
  /([\d,]+(?:\.\d+)?)\s*(?:inr|rupees)\b/gi,
];

function toRupees(num: string, unit?: string): number {
  const n = Number(num.replace(/,/g, ""));
  const u = (unit ?? "").toLowerCase();
  if (u === "k") return Math.round(n * 1000);
  if (u === "lakh" || u === "lac") return Math.round(n * 100000);
  return Math.round(n);
}

/** Every rupee amount mentioned in the text (currency-marked, "12k", or bare numbers ≥ 1000 that aren't years/dates). */
export function amountsIn(text: string): number[] {
  const found: number[] = [];
  let rest = text;
  for (const re of MONEY_PATTERNS) {
    rest = rest.replace(re, (m, num: string, unit?: string) => {
      found.push(toRupees(num, unit));
      return " ";
    });
  }
  rest = rest.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " "); // dates
  for (const m of rest.matchAll(/\b\d{1,3}(?:,\d{2,3})+\b|\b\d{4,}\b/g)) {
    const n = Number(m[0].replace(/,/g, ""));
    if (n >= 1900 && n <= 2100 && !m[0].includes(",")) continue; // a year
    if (n >= 1000) found.push(n);
  }
  return found;
}

const RIGHTS_WORDS = /exclusiv|usage rights?|ad rights?|whitelist|paid (usage|media)|licens|re-?use|repurpos|boost/i;

/** Section 4 checks on a draft body. Returns a reason string if the draft must be rejected. */
export function checkDraft(body: string, fee: number | null): string | null {
  if (!body.trim()) return "empty draft";
  if (body.length >= 1200) return "draft is 1,200 characters or longer";
  if (RIGHTS_WORDS.test(body)) return "draft mentions exclusivity or usage rights";
  const amounts = amountsIn(body);
  if (fee === null && amounts.length) return `draft mentions an amount (${amounts.join(", ")}) where none is allowed`;
  if (fee !== null && amounts.some((a) => a !== fee)) return `draft amount (${amounts.join(", ")}) differs from the fee ${fee}`;
  return null;
}

/** Drafts an email body with Gemini (8-second limit). Returns null to signal "use the fixed template". */
export async function draftBody(input: DraftInput): Promise<{ body: string } | { body: null; reason: string }> {
  if (!geminiConfigured()) return { body: null, reason: "Gemini not configured" };
  const feeText = input.fee !== null ? `₹${input.fee.toLocaleString("en-IN")}` : "(no amount)";
  const prompt =
    `Write the plain-text body of a short, warm email from Glowleaf (a skincare brand) to a creator.\n` +
    `Purpose: ${DRAFT_PURPOSE[input.kind]}\n` +
    `Greet them as: ${input.firstName}\n` +
    `Campaign: ${input.campaign}\nDeliverables: ${input.deliverables}\nPosting deadline: ${input.post_deadline}\n` +
    `Fee to state: ${feeText}\n` +
    `Rules: write the fee exactly as ${feeText} if a fee is given, and no other amount or number of rupees. ` +
    `Never mention exclusivity, usage rights, ads or content reuse. No subject line. Under 600 characters. Sign off as "Glowleaf Partnerships".`;
  try {
    const res = await withTimeout(
      ai().models.generateContent({ model: geminiModel(), contents: prompt, config: { temperature: 0.4, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }),
      8000,
      "Gemini drafting",
    );
    const body = (res.text ?? "").trim();
    const problem = checkDraft(body, input.fee);
    if (problem) return { body: null, reason: problem };
    return { body };
  } catch (e) {
    return { body: null, reason: (e as Error).message };
  }
}
