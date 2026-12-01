import { classifyReply, draftBody, geminiModel } from "../src/lib/ai";
console.log("model:", geminiModel());
const cases = [
  "Yes, happy to do it",
  "Can you do 13k?",
  "I need 18000, I have 200k followers and a 20k offer elsewhere",
  "Yes, but I want 6 months exclusivity",
  "Please stop emailing me",
  "asdf maybe idk",
];
for (const c of cases) {
  try {
    console.log(JSON.stringify(c), "->", JSON.stringify(await classifyReply({ replyText: c, offeredFee: 10000, deliverables: "1 Reel and 2 Stories" })));
  } catch (e) { console.log(JSON.stringify(c), "-> ERROR", (e as Error).message.slice(0, 300)); }
}
const d = await draftBody({ kind: "counter", firstName: "Riya", campaign: "Glow Serum Launch", deliverables: "1 Reel and 2 Stories", post_deadline: "2026-12-15", fee: 14000 });
console.log("draft:", d.body ?? `REJECTED -> template (${(d as { reason: string }).reason})`);
