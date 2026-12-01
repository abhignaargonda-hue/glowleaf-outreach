"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */
type View = "overview" | "upload" | "campaigns" | "mail" | "activity";
type Filter = "all" | "CONFIRMED" | "waiting" | "ESCALATED" | "DECLINED" | "NO_RESPONSE";

const fmt = (t?: string | null) => (t ? new Date(t).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "-");
const inr = (n?: number | null) => (n === null || n === undefined ? "-" : "₹" + Number(n).toLocaleString("en-IN"));
const STATUSES: { key: Filter; label: string; cls: string }[] = [
  { key: "CONFIRMED", label: "Confirmed", cls: "s-lime" },
  { key: "waiting", label: "Waiting", cls: "s-blue" },
  { key: "ESCALATED", label: "Escalated", cls: "s-orange" },
  { key: "DECLINED", label: "Declined", cls: "" },
  { key: "NO_RESPONSE", label: "No response", cls: "" },
];

export default function Dashboard() {
  const [state, setState] = useState<any>(null);
  const [view, setView] = useState<View>("overview");
  const [busy, setBusy] = useState<string | null>(null);
  const [lastCheck, setLastCheck] = useState<any>(null);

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

  const up = state?.upload;
  const waiting = up?.status === "accepted" ? up.invites.filter((i: any) => i.status === "waiting").length : 0;
  const NAV: { key: View; label: string; icon: string; count?: number }[] = [
    { key: "overview", label: "Overview", icon: "◎", count: waiting || undefined },
    { key: "upload", label: "Upload roster", icon: "↑" },
    { key: "campaigns", label: "Campaigns", icon: "▦", count: state?.uploads?.filter((u: any) => u.status === "accepted").length || undefined },
    { key: "mail", label: "Mail", icon: "✉", count: (state?.outbox?.length ?? 0) + (state?.inbox?.length ?? 0) || undefined },
    { key: "activity", label: "Activity log", icon: "≡" },
  ];
  const TITLES: Record<View, string> = { overview: "Overview", upload: "Upload roster", campaigns: "Campaigns", mail: "Mail", activity: "Activity log" };

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <span className="mark">
            <i style={{ background: "var(--blue)" }} />
          </span>
          Glowleaf
        </div>
        {NAV.map((n) => (
          <button key={n.key} className={`nav ${view === n.key ? "on" : ""}`} onClick={() => setView(n.key)}>
            <span style={{ width: 18, textAlign: "center" }}>{n.icon}</span>
            {n.label}
            {n.count ? <span className="cnt">{n.count}</span> : null}
          </button>
        ))}
        <div className="side-foot">
          <div className="row">
            <span className={`dot ${state?.gmail?.connected ? "on" : "off"}`} /> {state?.gmail?.connected ? "Gmail connected" : "Gmail not connected"}
          </div>
          <div style={{ wordBreak: "break-all", opacity: 0.75 }}>
            {state?.gmail?.connected ? state.gmail.address : <a href="/api/gmail/connect">Connect Gmail</a>}
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <span className={`dot ${state?.ai?.configured ? "on" : "off"}`} /> AI {state?.ai?.configured ? "ready" : "not set"}
          </div>
        </div>
      </aside>

      <main className="main">
        <div className="main-head">
          <h2>{TITLES[view]}</h2>
          <div className="top-right">
            <span className="sub">{lastCheck ? `Last check ${fmt(lastCheck.at)} · auto every 20 s` : ""}</span>
            <button className="btn" onClick={check} disabled={!!busy}>
              {busy === "Checking" ? "Checking…" : "Run check now"}
            </button>
          </div>
        </div>
        {state?.gmail && !state.gmail.connected && (
          <div className="panel errors" style={{ padding: "12px 18px" }}>
            {state.gmail.message} · <a href="/api/gmail/connect">Connect Gmail</a>
          </div>
        )}

        {view === "overview" && <Overview up={up} onUpload={() => setView("upload")} />}
        {view === "upload" && <UploadView up={up} reload={load} setBusy={setBusy} busy={busy} goOverview={() => setView("overview")} />}
        {view === "campaigns" && <Campaigns uploads={state?.uploads ?? []} />}
        {view === "mail" && <Mail outbox={state?.outbox ?? []} inbox={state?.inbox ?? []} />}
        {view === "activity" && <Activity events={state?.events ?? []} dne={state?.do_not_email ?? []} last={lastCheck} />}
      </main>
    </div>
  );
}

/* ---------------- Overview ---------------- */

function Overview({ up, onUpload }: { up: any; onUpload: () => void }) {
  const accepted = up?.status === "accepted";
  if (!accepted)
    return (
      <section className="panel blue" style={{ minHeight: 220 }}>
        <div className="eyebrow">No campaign running</div>
        <h1 style={{ fontSize: 32, margin: "10px 0", position: "relative", zIndex: 1 }}>
          Upload a roster. <em style={{ color: "var(--lime)", fontStyle: "normal" }}>Every creator</em> gets a clear answer.
        </h1>
        <button className="btn lime" style={{ position: "relative", zIndex: 1 }} onClick={onUpload}>
          Upload roster →
        </button>
      </section>
    );
  return <CampaignDetail detail={up} hero />;
}

/* Campaign detail: hero, clickable status tiles, filterable invitation list, summary */
function CampaignDetail({ detail, hero = false }: { detail: any; hero?: boolean }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string | null>(null);
  const invites: any[] = detail.invites ?? [];
  const count = (s: string) => invites.filter((i) => i.status === s).length;
  const closed = invites.length - count("waiting");
  const pct = invites.length ? Math.round((closed / invites.length) * 100) : 0;
  const shown = filter === "all" ? invites : invites.filter((i) => i.status === filter);

  return (
    <>
      {hero && (
        <section className="panel blue" style={{ marginBottom: 16 }}>
          <div className="eyebrow">
            Upload #{detail.upload_id} · {detail.filename}
          </div>
          <h1 style={{ fontSize: 32, margin: "10px 0 6px", position: "relative", zIndex: 1, maxWidth: "70%" }}>
            {invites[0]?.campaign || "Campaign"}: <em style={{ color: "var(--lime)", fontStyle: "normal" }}>{closed} of {invites.length}</em> settled
          </h1>
          <div className="progress">
            <div className="bar">
              <b style={{ width: `${pct}%` }} />
            </div>
            <strong>{pct}%</strong>
          </div>
        </section>
      )}

      <div className="stats">
        {STATUSES.map((s) => (
          <button key={s.key} className={`stat ${s.cls} ${filter === s.key ? "sel" : ""}`} onClick={() => setFilter(filter === s.key ? "all" : s.key)}>
            <div className="n">{count(s.key)}</div>
            <div className="l">{s.label}</div>
          </button>
        ))}
      </div>

      <div className="grid2">
        <section className="panel">
          <div className="h">
            <h3>{filter === "all" ? "All invitations" : `${STATUSES.find((s) => s.key === filter)?.label} (${shown.length})`}</h3>
            {filter !== "all" && (
              <button className="chip" onClick={() => setFilter("all")}>
                Show all
              </button>
            )}
          </div>
          {shown.length ? (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Invite</th>
                    <th>Creator</th>
                    <th>Status</th>
                    <th>Fee</th>
                    <th>{filter === "waiting" ? "Waiting since" : "Last update"}</th>
                    <th>Next</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((i) => (
                    <Fragment key={i.invite_id}>
                      <tr className="click" onClick={() => setOpen(open === i.invite_id ? null : i.invite_id)}>
                        <td className="mono">{i.invite_id}</td>
                        <td>
                          <div className="who">{i.creator}</div>
                          <div className="small">{i.creator_email}</div>
                        </td>
                        <td>
                          <span className={`status st-${i.status}`}>{i.status}</span>
                        </td>
                        <td>{i.status === "CONFIRMED" ? <strong>{inr(i.fee)}</strong> : i.status === "waiting" ? <span className="small">offered {inr(i.offered_fee)}</span> : "-"}</td>
                        <td className="small">{fmt(i.status === "waiting" ? i.last_sent_at : i.closed_at ?? i.last_sent_at)}</td>
                        <td className="small">{i.next_timer ? `${i.next_timer.what} · ${fmt(i.next_timer.due_at)}` : "-"}</td>
                      </tr>
                      {open === i.invite_id && (
                        <tr className="detail">
                          <td colSpan={6}>
                            <div className="kv">
                              <div>
                                <span>Last action</span>
                                {i.last_action || "-"}
                              </div>
                              <div>
                                <span>Campaign</span>
                                {i.campaign}
                              </div>
                              <div>
                                <span>Fees (standard / max)</span>
                                {inr(i.standard_fee)} / {inr(i.max_fee)}
                              </div>
                              <div>
                                <span>On the table</span>
                                {inr(i.offered_fee)}
                              </div>
                              <div>
                                <span>Last email to creator</span>
                                {fmt(i.last_sent_at)}
                              </div>
                              <div>
                                <span>Closed</span>
                                {fmt(i.closed_at)}
                              </div>
                              <div>
                                <span>One-time steps used</span>
                                {[i.reminder_used && "reminder", i.clarification_used && "clarification", i.fee_confirm_used && "fee-confirm", i.counter_used && "counter"].filter(Boolean).join(", ") || "none"}
                              </div>
                              <div>
                                <span>Manager</span>
                                {i.manager_email}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">Nobody in this group.</div>
          )}
        </section>

        <section className="panel summary">
          <div className="h">
            <h3>Summary</h3>
            <span className="sub">Creator outreach summary</span>
          </div>
          {detail.summaries?.length ? (
            detail.summaries.map((s: any) => (
              <div key={s.manager_email} style={{ marginBottom: 14 }}>
                <div className="sub">
                  Sent to {s.manager_email} · {fmt(s.sent_at)}
                </div>
                <pre>{s.text}</pre>
              </div>
            ))
          ) : (
            <>
              <p className="sub">Not sent yet: goes to each manager once every invitation is closed. Current lines:</p>
              <pre style={{ opacity: 0.7 }}>{(detail.summary_lines ?? []).map((l: string, k: number) => (invites[k]?.status === "waiting" ? `${invites[k].invite_id} | waiting…` : l)).join("\n")}</pre>
            </>
          )}
        </section>
      </div>
    </>
  );
}

/* ---------------- Upload ---------------- */

function UploadView({ up, reload, setBusy, busy, goOverview }: { up: any; reload: () => Promise<void>; setBusy: (b: string | null) => void; busy: string | null; goOverview: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<any>(null);

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    const f = fileRef.current?.files?.[0];
    if (!f) return;
    setBusy("Uploading");
    const fd = new FormData();
    fd.append("file", f);
    try {
      setResult(await (await fetch("/api/upload", { method: "POST", body: fd })).json());
    } catch (err) {
      setResult({ status: "rejected", errors: [String(err)], error_details: [] });
    }
    if (fileRef.current) fileRef.current.value = "";
    setFileName("");
    await reload();
    setBusy(null);
  }

  const errors: any[] = result?.status === "rejected" ? (result.error_details?.length ? result.error_details : (result.errors ?? []).map((m: string) => ({ message: m }))) : up?.status === "rejected" ? up.errors : [];

  return (
    <>
      <form className="panel drop" onSubmit={upload} style={{ marginBottom: 16 }}>
        <div>
          <div className="eyebrow">Creators + Invitations sheets</div>
          <h2>Upload creator roster</h2>
        </div>
        <label className="file">
          <input ref={fileRef} type="file" name="file" accept=".xlsx" onChange={(e) => setFileName(e.target.files?.[0]?.name ?? "")} />
          <strong>{fileName || "Choose .xlsx file"}</strong>
          <span className="sub">Every row is checked before anything is sent</span>
        </label>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button className="btn" type="submit" disabled={!!busy || !fileName}>
            {busy === "Uploading" ? "Uploading…" : "Upload & send offers"}
          </button>
          {result?.status === "accepted" && (
            <>
              <strong>Accepted · {result.invites.length} offer(s) queued</strong>
              <button type="button" className="btn ghost" onClick={goOverview}>
                View in overview →
              </button>
            </>
          )}
        </div>
        <code className="api">API: POST /api/upload · multipart form field &quot;file&quot;</code>
      </form>

      <section className={`panel ${errors.length ? "errors" : ""}`}>
        <div className="h">
          <h3>File errors</h3>
          {errors.length > 0 && <span className="sub">Nothing was sent to creators</span>}
        </div>
        {errors.length ? (
          <>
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
            {result?.manager_notified?.length ? <p className="sub">Error email sent to {result.manager_notified.join(", ")}</p> : null}
          </>
        ) : (
          <div className="empty">No file errors.</div>
        )}
      </section>
    </>
  );
}

/* ---------------- Campaigns ---------------- */

function Campaigns({ uploads }: { uploads: any[] }) {
  const [sel, setSel] = useState<number | null>(null);
  const [detail, setDetail] = useState<any>(null);

  useEffect(() => {
    if (sel === null) return;
    let live = true;
    const get = async () => {
      try {
        const d = await (await fetch(`/api/uploads/${sel}`, { cache: "no-store" })).json();
        if (live) setDetail(d);
      } catch {
        /* ignore */
      }
    };
    get();
    const t = setInterval(get, 20000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [sel]);

  if (!uploads.length) return <div className="panel empty">No uploads yet.</div>;
  return (
    <div className="grid2" style={{ gridTemplateColumns: "320px 1fr" }}>
      <section>
        {uploads.map((u) => (
          <div key={u.id} className={`camp ${sel === u.id ? "sel" : ""}`} onClick={() => setSel(u.id)}>
            <div>
              <div className="who">{u.status === "accepted" ? u.campaign || "Campaign" : "Rejected file"}</div>
              <div className="small">
                #{u.id} · {u.filename} · {fmt(u.created_at)}
              </div>
            </div>
            {u.status === "accepted" ? (
              <span className={`status ${u.completed_at ? "st-CONFIRMED" : "st-waiting"}`}>{u.completed_at ? "DONE" : `${u.closed}/${u.total}`}</span>
            ) : (
              <span className="status st-ESCALATED">{u.error_count} error(s)</span>
            )}
            {u.status === "accepted" && (
              <div className="mini">
                <b style={{ width: `${u.total ? (u.closed / u.total) * 100 : 0}%` }} />
              </div>
            )}
          </div>
        ))}
      </section>
      <section style={{ minWidth: 0 }}>
        {!sel || !detail ? (
          <div className="panel empty">Pick a campaign to see its invitations.</div>
        ) : detail.status === "rejected" ? (
          <section className="panel errors">
            <div className="h">
              <h3>Rejected: {detail.filename}</h3>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {detail.errors.map((e: any, i: number) => (
                <li key={i}>{e.message}</li>
              ))}
            </ul>
          </section>
        ) : (
          <CampaignDetail key={detail.upload_id} detail={detail} />
        )}
      </section>
    </div>
  );
}

/* ---------------- Mail ---------------- */

function Mail({ outbox, inbox }: { outbox: any[]; inbox: any[] }) {
  const [tab, setTab] = useState<"outbox" | "inbox">("outbox");
  return (
    <section className="panel">
      <div className="h">
        <div className="tabs">
          <button className={tab === "outbox" ? "on" : ""} onClick={() => setTab("outbox")}>
            Outbox {outbox.length}
          </button>
          <button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>
            Inbox {inbox.length}
          </button>
        </div>
        <span className="sub">Click an email to read it</span>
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
                  {m.ai_label?.intent && (
                    <span className="tag">
                      {m.ai_label.intent}
                      {m.ai_label.fee ? ` ${m.ai_label.fee}` : ""}
                    </span>
                  )}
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
  );
}

/* ---------------- Activity ---------------- */

function Activity({ events, dne, last }: { events: any[]; dne: string[]; last: any }) {
  const [lvl, setLvl] = useState<"all" | "info" | "warn" | "error">("all");
  const shown = lvl === "all" ? events : events.filter((e) => e.level === lvl);
  return (
    <section className="panel log">
      <div className="h">
        <div style={{ display: "flex", gap: 6 }}>
          {(["all", "info", "warn", "error"] as const).map((l) => (
            <button key={l} className={`chip ${lvl === l ? "on" : ""}`} onClick={() => setLvl(l)}>
              {l === "all" ? `All ${events.length}` : `${l} ${events.filter((e) => e.level === l).length}`}
            </button>
          ))}
        </div>
        <span className="sub">{last?.message ?? ""}</span>
      </div>
      {dne.length ? <p className="small">Do-not-email list: {dne.join(", ")}</p> : null}
      {shown.length ? (
        <ul style={{ maxHeight: "none" }}>
          {shown.map((e, i) => (
            <li key={i}>
              <span className={`lv ${e.level}`} />
              <span>
                {e.text}
                <div className="small">
                  {fmt(e.created_at)}
                  {e.upload_id ? ` · upload #${e.upload_id}` : ""}
                </div>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty">Nothing yet.</div>
      )}
    </section>
  );
}
