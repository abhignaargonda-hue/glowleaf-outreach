import { timingSafeEqual } from "crypto";

/** Accepts the admin key from the `x-admin-key` header (or `?key=` for browser testing). */
export function isAdmin(req: Request): boolean {
  const expected = process.env.ADMIN_KEY;
  if (!expected) return false;
  const given = req.headers.get("x-admin-key") ?? new URL(req.url).searchParams.get("key") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
