import { NextResponse } from "next/server";
import { uploadDetails } from "@/lib/state";
import { ensureSchema } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return NextResponse.json({ error: "Upload id must be a positive number" }, { status: 400 });
  try {
    await ensureSchema();
    const d = await uploadDetails(n);
    if (!d) return NextResponse.json({ error: `Upload ${n} not found` }, { status: 404 });
    return NextResponse.json(d);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}
