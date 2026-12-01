import fs from "fs";
import path from "path";
import { parseRoster, fileErrorSubject } from "../src/lib/roster";

const dir = process.argv[2] ?? "tests/files";
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".xlsx")).sort()) {
  const r = await parseRoster(fs.readFileSync(path.join(dir, f)));
  if (r.ok) {
    console.log(`ACCEPTED  ${f}: ${r.invites.length} invites`, r.invites.map((i) => `${i.invite_id}/${i.creator_id}/${i.post_deadline}`).join(" "));
  } else {
    console.log(`REJECTED  ${f}\n   subject: ${fileErrorSubject(r.errors)}\n   managers: ${r.managerEmails.join(", ") || "(none)"}`);
    for (const e of r.errors) console.log("   - " + e.message);
  }
}
