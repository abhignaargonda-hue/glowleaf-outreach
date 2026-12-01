import { neon } from "@neondatabase/serverless";

export function dbConfigured(): boolean {
  return !!process.env.DATABASE_URL;
}

export function sql() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Database not configured: DATABASE_URL is not set");
  return neon(url);
}

let schemaReady = false;

export async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  const q = sql();
  await q`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  schemaReady = true;
}

export async function getSetting(key: string): Promise<string | null> {
  await ensureSchema();
  const rows = (await sql()`SELECT value FROM settings WHERE key = ${key}`) as { value: string }[];
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await ensureSchema();
  await sql()`INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${value}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}
