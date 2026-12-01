import { gmailStatus } from "@/lib/gmail";

export const dynamic = "force-dynamic";

export default async function Home() {
  const status = await gmailStatus();
  return (
    <main style={{ maxWidth: 760, margin: "0 auto" }}>
      <h1>Glowleaf Creator Outreach</h1>
      <p>
        <strong>Gmail:</strong> {status.message}
        {!status.connected && <> (<a href="/api/gmail/connect">connect Gmail</a>)</>}
      </p>
      <h2>Step 1: Gmail check</h2>
      <ul>
        <li><code>GET /api/gmail/connect</code>: start Google consent</li>
        <li><code>GET /api/debug/send-test?to=…</code>: send a test email (header <code>x-admin-key</code>)</li>
        <li><code>GET /api/debug/inbox</code>: last 10 replies (header <code>x-admin-key</code>)</li>
      </ul>
    </main>
  );
}
