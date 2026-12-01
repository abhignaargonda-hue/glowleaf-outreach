"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */
type State = any;

const fmt = (t?: string | null) => (t ? new Date(t).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
const inr = (n?: number | null) => (n === null || n === undefined ? "-" : "₹" + Number(n).toLocaleString("en-IN"));

export default function Dashboard() {
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastCheck, setLastCheck] = useState<any>(null);
  const [uploadResult, setUploadResult] = useState<any>(null);
  const [fileName, setFileName] = useState("");
  const [tab, setTab] = useState<"outbox" | "inbox">("outbox");
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setState(await (await fetch("/api/state", { cache: "no-store" })).json());
    } catch {
      /* keep last state */
    }
  }, []);

  const check = useCallback(async () => {
    setBusy("Checking");
    try {
      setLastCheck({ at: new Date().toISOString(), ...(await (await fetch("/api/tick", { method: "POST" })).json()) });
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
    setBusy("Uploading");
    const fd = new FormData();
    fd.append("file", f);
    try {
      setUploadResult(await (await fetch("/api/upload", { method: "POST", body: fd })).json());
    } catch (err) {
      setUploadResult({ status: "rejected", errors: [String(err)] });
    }
    if (fileRef.current) fileRef.current.value = "";
    setFileName("");
    await load();
    setBusy(null);
  }

  const up = state?.upload;
  const accepted = up?.status === "accepted";
  const invites: any[] = accepted ? up.invites : [];
  const count = (s: string) => invites.filter((i) => i.status === s).length;
  const closed = invites.length - count("waiting");
  const pct = invites.length ? Math.round((closed / invites.length) * 100) : 0;
  const errors: any[] = up?.status === "rejected" ? up.errors : [];
  const outbox: any[] = state?.outbox ?? [];
  const inbox: any[] = state?.inbox ?? [];

  return (
    <div className="wrap">
      {/* top bar: brand, Gmail status, run check */}
      <div className="top">
        <div className="brand">
          <span className="mark">
            <i />
          </span>
          Glowleaf Outreach
        </div>
        <div className="top-right">
          <span className="pill">
            <span className={`dot ${state?.gmail?.connected ? "on" : "off"}`} />
            {state?.gmail?.message ?? "Loading…"}
            {state?.gmail && !state.gmail.connected && <a href="/api/gmail/connect">Connect</a>}
          </span>
          <span className="pill">
            <span className={`dot ${state?.ai?.configured ? "on" : "off"}`} />
            AI {state?.ai?.configured ? state.ai.model : "not set"}
          </span>
          <button className="btn" onClick={check} disabled={!!busy}>
            {busy === "Checking" ? "Checking…" : "Run check now"}
          </button>
        </div>
      </div>

      {/* hero + upload */}
      <div className="hero">
        <section className="panel blue">
          <div className="eyebrow">{accepted ? `Upload #${up.upload_id} · ${up.filename}` : "No campaign running"}</div>
          <h1>
            {accepted ? (
              <>
                {invites[0]?.campaign || "Campaign"}: <em>{closed} of {invites.length}</em> settled
              </>
            ) : (
              <>
                Upload a roster. <em>Every creator</em> gets a clear answer.
              </>
            )}
          </h1>
          <p>
            Offers at the standard fee, negotiation only up to the approved max, and anything about exclusivity or ad rights goes to the brand manager.
          </p>
          {accepted && (
            <div className="progress">
              <div className="bar">
                <b style={{ width: `${pct}%` }} />
              </div>
              <strong>{pct}%</strong>
            </div>
          )}
        </section>

        <form className="panel drop" onSubmit={upload}>
          <div>
            <div className="eyebrow">Step 1</div>
            <h2>Upload creator roster</h2>
          </div>
          <label className="file">
            <input ref={fileRef} type="file" name="file" accept=".xlsx" onChange={(e) => setFileName(e.target.files?.[0]?.name ?? "")} />
            <strong>{fileName || "Choose .xlsx file"}</strong>
            <span className="sub">Creators + Invitations sheets</span>
          </label>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <button className="btn" type="submit" disabled={!!busy || !fileName}>
              {busy === "Uploading" ? "Uploading…" : "Upload & send offers"}
            </button>
            {uploadResult && (
              <span className="sub" style={{ color: "#14131a" }}>
                {uploadResult.status === "accepted" ? `Accepted · upload #${uploadResult.upload_id}` : "Rejected: see file errors"}
              </span>
            )}
          </div>
          <code className="api">API: POST /api/upload · multipart field &quot;file&quot;</code>
        </form>
      </div>

      {/* file errors */}
      {errors.length > 0 && (
        <section className="panel errors">
          <div className="h">
            <h3>File errors: nothing was sent to creators</h3>
            <span className="sub">{up.filename}</span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {errors.map((e, i) => (
              <li key={i}>
                <span className="loc">
                  {e.sheet ?? "File"}
                  {e.row ? ` · row ${e.row}` : ""}
                </span>
                {e.message}
              </li>
            ))}
          </ul>
          {uploadResult?.manager_notified?.length ? <p className="sub">Error email sent to {uploadResult.manager_notified.join(", ")}</p> : null}
        </section>
      )}

      {/* stats */}
      {accepted && (
        <div className="stats">
          <Stat n={count("CONFIRMED")} l="Confirmed" cls="s-lime" />
          <Stat n={count("waiting")} l="Waiting" cls="s-blue" />
          <Stat n={count("ESCALATED")} l="Escalated" cls="s-orange" />
          <Stat n={count("DECLINED")} l="Declined" />
          <Stat n={count("NO_RESPONSE")} l="No response" />
        </div>
      )}

      {/* invitations + summary */}
      <div className="grid2">
        <section className="panel">
          <div className="h">
            <h3>Invitations</h3>
            <span className="sub">
              {lastCheck ? `Last check ${fmt(lastCheck.at)}` : ""} · refreshes every 20 s
            </span>
          </div>
          {accepted ? (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Invite</th>
                    <th>Creator</th>
                    <th>Status</th>
                    <th>Fee</th>
                    <th>Last action</th>
                    <th>Next timer</th>
                  </tr>
                </thead>
                <tbody>
                  {invites.map((i) => (
                    <tr key={i.invite_id}>
                      <td className="mono">{i.invite_id}</td>
                      <td>
                        <div className="who">{i.creator}</div>
                        <div className="small">{i.campaign}</div>
                      </td>
                      <td>
                        <span className={`status st-${i.status}`}>{i.status}</span>
                      </td>
                      <td>
                        {i.status === "CONFIRMED" ? <strong>{inr(i.fee)}</strong> : i.status === "waiting" ? <span className="small">offered {inr(i.offered_fee)}</span> : "-"}
                      </td>
                      <td className="small" style={{ maxWidth: 260 }}>
                        {i.last_action}
                      </td>
                      <td className="small">{i.next_timer ? `${i.next_timer.what} · ${fmt(i.next_timer.due_at)}` : "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">Upload a roster to start.</div>
          )}
        </section>

        <section className="panel summary">
          <div className="h">
            <h3>Summary</h3>
            <span className="sub">Creator outreach summary</span>
          </div>
          {up?.summaries?.length ? (
            up.summaries.map((s: any) => (
              <div key={s.manager_email} style={{ marginBottom: 14 }}>
                <div className="sub">
                  To {s.manager_email} · {fmt(s.sent_at)}
                </div>
                <pre>{s.text}</pre>
              </div>
            ))
          ) : (
            <p className="sub">Sent to each manager once every invitation is closed.</p>
          )}
        </section>
      </div>

      {/* outbox / inbox + log */}
      <div className="grid2">
        <section className="panel">
          <div className="h">
            <h3>Email</h3>
            <div className="tabs">
              <button className={tab === "outbox" ? "on" : ""} onClick={() => setTab("outbox")}>
                Outbox {outbox.length}
              </button>
              <button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>
                Inbox {inbox.length}
              </button>
            </div>
          </div>
          {tab === "outbox" &&
            (outbox.length ? (
              outbox.map((m) => (
                <details className="mail" key={m.id}>
                  <summary>
                    <span className="subj">{m.subject}</span>
                    <span className="small">{fmt(m.sent_at ?? m.created_at)}</span>
                    <span className="small">To {m.to_email}</span>
                    <span style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                      {m.drafted_by === "ai" && <span className="tag ai">AI wording</span>}
                      <span className={`tag ${m.status}`}>{m.status}</span>
                    </span>
                  </summary>
                  {m.error && <p className="small">{m.error}</p>}
                  <pre>{m.body}</pre>
                  {m.note && <p className="small">{m.note}</p>}
                </details>
              ))
            ) : (
              <div className="empty">No emails sent yet.</div>
            ))}
          {tab === "inbox" &&
            (inbox.length ? (
              inbox.map((m) => (
                <details className="mail" key={m.id}>
                  <summary>
                    <span className="subj">{m.subject || "(no subject)"}</span>
                    <span className="small">{fmt(m.created_at)}</span>
                    <span className="small">
                      From {m.from_email}
                      {m.invite_id ? ` · ${m.invite_id}` : ""}
                    </span>
                    <span style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                      {m.status === "ignored" ? <span className="tag blocked">ignored</span> : <span className="tag ai">rule {m.rule_row}</span>}
                      {m.ai_label?.intent && <span className="tag">{m.ai_label.intent}{m.ai_label.fee ? ` ${m.ai_label.fee}` : ""}</span>}
                    </span>
                  </summary>
                  <pre>{m.body}</pre>
                  {m.note && <p className="small">{m.note}</p>}
                  {m.ai_label && <code className="small">{JSON.stringify(m.ai_label)}</code>}
                </details>
              ))
            ) : (
              <div className="empty">No replies yet.</div>
            ))}
        </section>

        <section className="panel log">
          <div className="h">
            <h3>Activity</h3>
            <span className="sub">{lastCheck?.message ?? ""}</span>
          </div>
          {state?.do_not_email?.length ? <p className="small">Do-not-email: {state.do_not_email.join(", ")}</p> : null}
          {state?.events?.length ? (
            <ul>
              {state.events.map((e: any, i: number) => (
                <li key={i}>
                  <span className={`lv ${e.level}`} />
                  <span>
                    {e.text}
                    <div className="small">{fmt(e.created_at)}</div>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="empty">Nothing yet.</div>
          )}
        </section>
      </div>
    </div>
  );
}

function Stat({ n, l, cls = "" }: { n: number; l: string; cls?: string }) {
  return (
    <div className={`stat ${cls}`}>
      <div className="n">{n}</div>
      <div className="l">{l}</div>
    </div>
  );
}
