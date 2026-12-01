"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */
type State = any;

const fmt = (t?: string | null) => (t ? new Date(t).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "");

const STATUS_COLOR: Record<string, string> = {
  CONFIRMED: "#1e7d3a",
  DECLINED: "#9a3a2a",
  NO_RESPONSE: "#6b6b6b",
  ESCALATED: "#a86400",
  waiting: "#2a5d9a",
};

export default function Dashboard() {
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastCheck, setLastCheck] = useState<any>(null);
  const [uploadResult, setUploadResult] = useState<any>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/state", { cache: "no-store" });
      setState(await r.json());
    } catch (e) {
      setState((s: State) => ({ ...(s ?? {}), load_error: String(e) }));
    }
  }, []);

  const check = useCallback(async () => {
    setBusy("Running check…");
    try {
      const r = await fetch("/api/tick", { method: "POST" });
      setLastCheck({ at: new Date().toISOString(), ...(await r.json()) });
    } catch (e) {
      setLastCheck({ at: new Date().toISOString(), ok: false, message: String(e) });
    }
    await load();
    setBusy(null);
  }, [load]);

  useEffect(() => {
    load();
    check();
    const t = setInterval(check, 20000); // each refresh also runs a check
    return () => clearInterval(t);
  }, [load, check]);

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    const f = fileRef.current?.files?.[0];
    if (!f) return;
    setBusy("Uploading…");
    const fd = new FormData();
    fd.append("file", f);
    try {
      const r = await fetch("/api/upload", { method: "POST", body: fd });
      setUploadResult(await r.json());
    } catch (err) {
      setUploadResult({ status: "rejected", errors: [String(err)] });
    }
    if (fileRef.current) fileRef.current.value = "";
    await load();
    setBusy(null);
  }

  const up = state?.upload;
  const errors: any[] = up?.status === "rejected" ? up.errors : [];

  return (
    <main style={{ maxWidth: 1180, margin: "0 auto" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
        <h1 style={{ margin: "0 0 4px" }}>Glowleaf Creator Outreach</h1>
        <span style={{ color: "#666", fontSize: 13 }}>{busy ?? (lastCheck ? `Last check ${fmt(lastCheck.at)}: ${lastCheck.message}` : "")}</span>
      </header>

      {/* 7. Run check + Gmail status */}
      <section style={box}>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <button onClick={check} disabled={!!busy} style={btn}>
            Run check now
          </button>
          <span>
            <strong>Gmail:</strong> {state?.gmail?.message ?? "…"}
            {state?.gmail && !state.gmail.connected && (
              <>
                {" "}
                (<a href="/api/gmail/connect">connect</a>)
              </>
            )}
          </span>
          <span style={{ color: "#666", fontSize: 13 }}>
            AI: {state?.ai?.configured ? state.ai.model : "GEMINI_API_KEY not set"} · reminder after {state?.timers?.reminder_minutes} min, no response{" "}
            {state?.timers?.no_response_minutes} min after reminder · page refreshes and checks every 20 s
          </span>
        </div>
        {state?.db_error && <p style={{ color: "#9a3a2a" }}>Database: {state.db_error}</p>}
      </section>

      {/* 1. Upload */}
      <section style={box}>
        <h2 style={h2}>1. Upload roster</h2>
        <form onSubmit={upload} style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <input ref={fileRef} type="file" name="file" accept=".xlsx" />
          <button type="submit" disabled={!!busy} style={btn}>
            Upload
          </button>
          <code style={{ fontSize: 12, color: "#555" }}>API: curl -F &quot;file=@roster.xlsx&quot; {typeof window !== "undefined" ? window.location.origin : ""}/api/upload</code>
        </form>
        {uploadResult && (
          <p style={{ marginBottom: 0 }}>
            Last upload: <strong>{uploadResult.status}</strong>
            {uploadResult.upload_id ? ` (upload ${uploadResult.upload_id})` : ""}
            {uploadResult.manager_notified?.length ? ` · error email sent to ${uploadResult.manager_notified.join(", ")}` : ""}
            {uploadResult.gmail && uploadResult.status === "accepted" ? ` · ${uploadResult.gmail}` : ""}
          </p>
        )}
      </section>

      {/* 2. File errors */}
      <section style={box}>
        <h2 style={h2}>2. File errors</h2>
        {errors.length ? (
          <>
            <p style={{ color: "#9a3a2a", marginTop: 0 }}>
              “{up.filename}” was rejected. Nothing was sent to creators.
            </p>
            <Table head={["Sheet", "Row", "Problem"]} rows={errors.map((e) => [e.sheet ?? "-", e.row ?? "-", e.message])} />
          </>
        ) : (
          <p style={muted}>No file errors{up ? ` in the latest upload (“${up.filename}”).` : "."}</p>
        )}
      </section>

      {/* 3. Current upload */}
      <section style={box}>
        <h2 style={h2}>3. Current upload {up?.status === "accepted" ? `#${up.upload_id} · ${up.filename}` : ""}</h2>
        {up?.status === "accepted" ? (
          <Table
            head={["Invite", "Creator", "Campaign", "Status", "Fee", "Last action", "Next timer due"]}
            rows={up.invites.map((i: any) => [
              i.invite_id,
              `${i.creator} (${i.creator_id})`,
              i.campaign,
              <span key="s" style={{ color: STATUS_COLOR[i.status] ?? "#333", fontWeight: 600 }}>
                {i.status}
              </span>,
              i.fee ?? (i.status === "waiting" ? `offered ${i.offered_fee}` : "-"),
              i.last_action ?? "",
              i.next_timer ? `${i.next_timer.what} at ${fmt(i.next_timer.due_at)}` : "-",
            ])}
          />
        ) : (
          <p style={muted}>No accepted upload yet.</p>
        )}
      </section>

      {/* 6. Summary */}
      <section style={box}>
        <h2 style={h2}>6. Summary</h2>
        {up?.summaries?.length ? (
          up.summaries.map((s: any) => (
            <div key={s.manager_email} style={{ marginBottom: 12 }}>
              <div style={muted}>
                To {s.manager_email} · {fmt(s.sent_at)} · subject “Creator outreach summary”
              </div>
              <pre style={pre}>{s.text}</pre>
            </div>
          ))
        ) : (
          <p style={muted}>The summary is sent once every invitation in the upload is closed.</p>
        )}
      </section>

      {/* 4. Outbox */}
      <section style={box}>
        <h2 style={h2}>4. Outbox ({state?.outbox?.length ?? 0})</h2>
        <Table
          head={["Time", "To", "Subject", "Status", "Body"]}
          rows={(state?.outbox ?? []).map((m: any) => [
            fmt(m.sent_at ?? m.created_at),
            m.to_email,
            m.subject,
            <span key="s" title={m.error ?? ""} style={{ color: m.status === "sent" ? "#1e7d3a" : m.status === "blocked" ? "#a86400" : m.status === "failed" ? "#9a3a2a" : "#333" }}>
              {m.status}
              {m.error ? `: ${m.error}` : ""}
              {m.drafted_by === "ai" ? " · AI wording" : ""}
            </span>,
            <details key="b">
              <summary>view</summary>
              <pre style={pre}>{m.body}</pre>
              {m.note && <div style={muted}>{m.note}</div>}
            </details>,
          ])}
        />
      </section>

      {/* 5. Inbox */}
      <section style={box}>
        <h2 style={h2}>5. Inbox ({state?.inbox?.length ?? 0})</h2>
        <Table
          head={["Time", "From", "Invite", "Text", "AI label", "Rule applied"]}
          rows={(state?.inbox ?? []).map((m: any) => [
            fmt(m.created_at),
            m.from_email,
            m.invite_id ?? "-",
            <span key="t" style={{ whiteSpace: "pre-wrap" }}>{m.body}</span>,
            m.ai_label ? <code key="l" style={{ fontSize: 11 }}>{JSON.stringify(m.ai_label)}</code> : "-",
            m.status === "ignored" ? m.note : `Row ${m.rule_row}${m.note ? ` · ${m.note}` : ""}`,
          ])}
        />
      </section>

      <section style={box}>
        <h2 style={h2}>Log</h2>
        {state?.do_not_email?.length ? <p style={muted}>Do-not-email list: {state.do_not_email.join(", ")}</p> : null}
        <Table head={["Time", "Level", "Event"]} rows={(state?.events ?? []).map((e: any) => [fmt(e.created_at), e.level, e.text])} />
      </section>
    </main>
  );
}

function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  if (!rows.length) return <p style={muted}>Nothing yet.</p>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} style={{ textAlign: "left", borderBottom: "1px solid #ddd", padding: "6px 8px", whiteSpace: "nowrap" }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j} style={{ borderBottom: "1px solid #eee", padding: "6px 8px", verticalAlign: "top" }}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const box: React.CSSProperties = { background: "#fff", border: "1px solid #e6e4dc", borderRadius: 8, padding: "12px 16px", margin: "12px 0" };
const h2: React.CSSProperties = { fontSize: 17, margin: "0 0 10px" };
const muted: React.CSSProperties = { color: "#777", fontSize: 13 };
const btn: React.CSSProperties = { padding: "6px 14px", borderRadius: 6, border: "1px solid #2f6b3f", background: "#2f6b3f", color: "#fff", cursor: "pointer" };
const pre: React.CSSProperties = { whiteSpace: "pre-wrap", background: "#f6f5f0", padding: 8, borderRadius: 6, margin: "4px 0", fontSize: 12 };
