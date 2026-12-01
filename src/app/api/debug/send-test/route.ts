import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/admin";
import { sendEmail } from "@/lib/gmail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function handle(req: Request) {
  if (!isAdmin(req)) return NextResponse.json({ error: "Unauthorised: send header x-admin-key" }, { status: 401 });
  const to = (new URL(req.url).searchParams.get("to") ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(to)) return NextResponse.json({ error: "Give a valid address: ?to=someone@example.com" }, { status: 400 });
  try {
    const stamp = new Date().toISOString();
    const r = await sendEmail({
      to,
      subject: "[TEST-001] Glowleaf Gmail check",
      body: `Hello,\n\nThis is a test email from the Glowleaf outreach app (sent ${stamp}).\nPlease reply to this email with any short message so we can check that replies are read.\n\nThanks,\nGlowleaf`,
    });
    return NextResponse.json({ status: "sent", to, ...r });
  } catch (e) {
    return NextResponse.json({ status: "failed", error: (e as Error).message }, { status: 502 });
  }
}

export const GET = handle;
export const POST = handle;
