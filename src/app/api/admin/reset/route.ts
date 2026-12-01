import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/admin";
import { ensureSchema, q } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!isAdmin(req)) return NextResponse.json({ error: "Unauthorised: send header x-admin-key" }, { status: 401 });
  try {
    await ensureSchema();
    // uploads cascade to creators, invites, messages and summaries; Gmail connection is kept.
    await q(`DELETE FROM uploads`);
    await q(`DELETE FROM messages`);
    await q(`DELETE FROM do_not_email`);
    await q(`DELETE FROM events`);
    await q(`UPDATE tick_lock SET locked_until = 'epoch'`);
    return NextResponse.json({ status: "reset", cleared: ["uploads", "creators", "invites", "messages", "summaries", "do_not_email", "events"] });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}
