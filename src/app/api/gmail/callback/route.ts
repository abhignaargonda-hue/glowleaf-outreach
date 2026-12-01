import { completeConnect } from "@/lib/gmail";
import { dbConfigured } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function page(text: string, status = 200) {
  const safe = text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Gmail</title><body style="font-family:system-ui;padding:2rem"><p>${safe}</p><p><a href="/">Back to the app</a></p></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const error = params.get("error");
  if (error) return page(`Google sign-in was not completed: ${error}`, 400);
  const code = params.get("code");
  if (!code) return page("Missing authorisation code. Open /api/gmail/connect to start again.", 400);
  if (!dbConfigured()) return page("Database not configured: DATABASE_URL is not set, so the Gmail token cannot be stored.", 503);
  try {
    const address = await completeConnect(code);
    return page(`Gmail connected: ${address}`);
  } catch (e) {
    return page(`Gmail connection failed: ${(e as Error).message}`, 500);
  }
}
