import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/admin";
import { listReplies } from "@/lib/gmail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isAdmin(req)) return NextResponse.json({ error: "Unauthorised: send header x-admin-key" }, { status: 401 });
  try {
    const replies = await listReplies(10);
    return NextResponse.json({ count: replies.length, replies });
  } catch (e) {
    return NextResponse.json({ status: "failed", error: (e as Error).message }, { status: 502 });
  }
}
