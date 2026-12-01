import { neon, NeonQueryFunction } from "@neondatabase/serverless";

export function dbConfigured(): boolean {
  return !!process.env.DATABASE_URL;
}

let client: NeonQueryFunction<false, false> | null = null;

export function sql(): NeonQueryFunction<false, false> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Database not configured: DATABASE_URL is not set");
  if (!client) client = neon(url);
  return client;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Row = Record<string, any>;

/** Runs a parameterised query ($1, $2 …) and returns rows. */
export async function q<T = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await sql().query(text, params)) as T[];
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS uploads (
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    filename TEXT,
    status TEXT NOT NULL,              -- accepted | rejected
    errors JSONB NOT NULL DEFAULT '[]',
    completed_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS creators (
    id SERIAL PRIMARY KEY,
    upload_id INT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    creator_id TEXT NOT NULL,
    name TEXT,
    email TEXT NOT NULL,
    niche TEXT,
    standard_fee INT,
    max_fee INT,
    row_num INT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS invites (
    id SERIAL PRIMARY KEY,
    upload_id INT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    invite_id TEXT NOT NULL,
    creator_ref INT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
    campaign TEXT NOT NULL DEFAULT '',
    deliverables TEXT NOT NULL DEFAULT '',
    post_deadline TEXT NOT NULL DEFAULT '',
    manager_email TEXT NOT NULL,
    sheet_order INT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',  -- waiting | CONFIRMED | DECLINED | NO_RESPONSE | ESCALATED
    offered_fee INT NOT NULL,
    final_fee INT,
    counter_used BOOLEAN NOT NULL DEFAULT false,
    clarification_used BOOLEAN NOT NULL DEFAULT false,
    fee_confirm_used BOOLEAN NOT NULL DEFAULT false,
    reminder_used BOOLEAN NOT NULL DEFAULT false,
    gmail_thread_id TEXT,
    last_rfc_message_id TEXT,
    last_sent_at TIMESTAMPTZ,
    last_action TEXT,
    closed_at TIMESTAMPTZ,
    UNIQUE (upload_id, invite_id)
  )`,
  `CREATE INDEX IF NOT EXISTS invites_thread_idx ON invites (gmail_thread_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    direction TEXT NOT NULL,           -- out | in
    kind TEXT NOT NULL,                -- offer, reminder, ..., reply, ignored
    upload_id INT REFERENCES uploads(id) ON DELETE CASCADE,
    invite_ref INT REFERENCES invites(id) ON DELETE CASCADE,
    to_email TEXT,
    from_email TEXT,
    subject TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    fee INT,
    status TEXT NOT NULL,              -- out: pending|sent|failed|blocked ; in: processed|ignored
    attempts INT NOT NULL DEFAULT 0,
    error TEXT,
    gmail_message_id TEXT UNIQUE,
    gmail_thread_id TEXT,
    ai_label JSONB,
    rule_row TEXT,
    note TEXT,
    drafted_by TEXT,                   -- ai | template
    sent_at TIMESTAMPTZ
  )`,
  // Guard 6: one of each action per invitation (blocked attempts don't occupy the slot).
  `CREATE UNIQUE INDEX IF NOT EXISTS messages_one_action_per_invite
     ON messages (invite_ref, kind)
     WHERE direction = 'out' AND status <> 'blocked' AND invite_ref IS NOT NULL
       AND kind IN ('offer','reminder','clarification','fee_confirm','counter','confirmed','polite_no','passed_on','escalation')`,
  `CREATE TABLE IF NOT EXISTS do_not_email (
    email TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    source TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS summaries (
    id SERIAL PRIMARY KEY,
    upload_id INT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    manager_email TEXT NOT NULL,
    body TEXT NOT NULL,
    message_ref INT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (upload_id, manager_email)
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    level TEXT NOT NULL,               -- info | warn | error
    text TEXT NOT NULL,
    upload_id INT
  )`,
  `CREATE TABLE IF NOT EXISTS tick_lock (
    id INT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL,
    holder TEXT
  )`,
  `INSERT INTO tick_lock (id, locked_until) VALUES (1, 'epoch') ON CONFLICT (id) DO NOTHING`,
];

let schemaReady: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const stmt of SCHEMA) await sql().query(stmt);
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

export async function getSetting(key: string): Promise<string | null> {
  await ensureSchema();
  const rows = await q<{ value: string }>(`SELECT value FROM settings WHERE key = $1`, [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await ensureSchema();
  await q(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
}

export async function logEvent(level: "info" | "warn" | "error", text: string, uploadId: number | null = null) {
  try {
    await q(`INSERT INTO events (level, text, upload_id) VALUES ($1, $2, $3)`, [level, text, uploadId]);
  } catch {
    /* logging must never crash the app */
  }
}
