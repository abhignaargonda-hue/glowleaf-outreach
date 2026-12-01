import { NextResponse } from "next/server";
import { runTick } from "@/lib/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function handle() {
  try {
    return NextResponse.json(await runTick());
  } catch (e) {
    return NextResponse.json({ ok: false, message: (e as Error).message });
  }
}

export const GET = handle;
export const POST = handle;
