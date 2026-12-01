import ExcelJS from "exceljs";

export const CREATOR_COLUMNS = ["creator_id", "name", "email", "niche", "standard_fee", "max_fee"] as const;
export const INVITE_COLUMNS = ["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"] as const;

export type FileError = {
  sheet: string | null;
  row: number | null;
  message: string;
  invite_ids: string[];
};

export type CreatorRow = {
  row: number;
  creator_id: string;
  name: string;
  email: string;
  niche: string;
  standard_fee: number;
  max_fee: number;
};

export type InviteRow = {
  row: number;
  order: number;
  invite_id: string;
  creator_id: string;
  campaign: string;
  deliverables: string;
  post_deadline: string;
  manager_email: string;
};

export type ParseResult =
  | { ok: true; creators: CreatorRow[]; invites: InviteRow[]; managerEmails: string[] }
  | { ok: false; errors: FileError[]; managerEmails: string[] };

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[A-Za-z]{2,}$/;

export function isValidEmail(v: string): boolean {
  return EMAIL_RE.test(v);
}

const norm = (s: string) => s.trim().toLowerCase();

/** Converts any exceljs cell value to a primitive (string | number | Date | null). */
function cellValue(v: ExcelJS.CellValue): string | number | Date | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "boolean") return String(v);
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    const o = v as unknown as Record<string, unknown>;
    if ("richText" in o && Array.isArray(o.richText)) return (o.richText as { text: string }[]).map((r) => r.text).join("");
    if ("text" in o && typeof o.text === "string") return o.text; // hyperlink (e.g. mailto)
    if ("result" in o) return cellValue(o.result as ExcelJS.CellValue); // formula
    if ("error" in o) return null;
  }
  return String(v);
}

function asText(v: string | number | Date | null): string {
  if (v === null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
}

/** Excel serial day number → YYYY-MM-DD. */
function serialToDate(n: number): string {
  const ms = Math.round((n - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 10);
}

function asDate(v: string | number | Date | null): string {
  if (v === null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "number") return v > 20000 && v < 80000 ? serialToDate(v) : String(v);
  const s = v.trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
}

/** Fee: number or numeric text ("10000", "10,000") → integer rupees. */
export function parseFee(v: string | number | Date | null): { kind: "blank" } | { kind: "nan" } | { kind: "ok"; value: number } {
  if (v === null) return { kind: "blank" };
  if (v instanceof Date) return { kind: "nan" };
  if (typeof v === "number") return Number.isFinite(v) ? { kind: "ok", value: Math.round(v) } : { kind: "nan" };
  const s = v.trim();
  if (!s) return { kind: "blank" };
  const cleaned = s.replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return { kind: "nan" };
  return { kind: "ok", value: Math.round(Number(cleaned)) };
}

type Sheet = {
  name: string;
  headers: Map<string, number>; // normalised header -> column index
  rows: { row: number; get: (col: string) => string | number | Date | null }[];
};

function readSheet(ws: ExcelJS.Worksheet): Sheet {
  const headers = new Map<string, number>();
  let headerRow = 0;
  const rows: Sheet["rows"] = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = (row.values as ExcelJS.CellValue[]).map(cellValue);
    const nonEmpty = values.some((x) => x !== null && asText(x) !== "");
    if (!nonEmpty) return; // fully empty row
    if (!headerRow) {
      headerRow = rowNumber;
      values.forEach((h, idx) => {
        const key = norm(asText(h));
        if (key && !headers.has(key)) headers.set(key, idx);
      });
      return;
    }
    rows.push({
      row: rowNumber,
      get: (col: string) => {
        const idx = headers.get(col);
        return idx === undefined ? null : (values[idx] ?? null);
      },
    });
  });
  return { name: ws.name, headers, rows };
}

export async function parseRoster(buffer: ArrayBuffer | Buffer): Promise<ParseResult> {
  const errors: FileError[] = [];
  const wb = new ExcelJS.Workbook();
  try {
    // exceljs accepts a Node Buffer
    await wb.xlsx.load(Buffer.from(buffer as ArrayBuffer) as unknown as ExcelJS.Buffer);
  } catch {
    return { ok: false, errors: [{ sheet: null, row: null, message: "File must be an .xlsx in the Glowleaf template format.", invite_ids: [] }], managerEmails: [] };
  }

  let creatorsWs: ExcelJS.Worksheet | undefined;
  let invitesWs: ExcelJS.Worksheet | undefined;
  wb.eachSheet((ws) => {
    const n = norm(ws.name);
    if (n === "creators" && !creatorsWs) creatorsWs = ws;
    if (n === "invitations" && !invitesWs) invitesWs = ws;
  });

  if (!creatorsWs) errors.push({ sheet: "Creators", row: null, message: "Missing sheet: Creators", invite_ids: [] });
  if (!invitesWs) errors.push({ sheet: "Invitations", row: null, message: "Missing sheet: Invitations", invite_ids: [] });

  const cs = creatorsWs ? readSheet(creatorsWs) : null;
  const is = invitesWs ? readSheet(invitesWs) : null;

  const missingCols = (s: Sheet | null, label: string, cols: readonly string[]) => {
    if (!s) return new Set<string>();
    const missing = new Set<string>();
    for (const c of cols) {
      if (!s.headers.has(c)) {
        missing.add(c);
        errors.push({ sheet: label, row: null, message: `${label} sheet is missing column: ${c}`, invite_ids: [] });
      }
    }
    return missing;
  };
  const cMissing = missingCols(cs, "Creators", CREATOR_COLUMNS);
  const iMissing = missingCols(is, "Invitations", INVITE_COLUMNS);
  const has = (missing: Set<string>, col: string) => !missing.has(col);

  // ---------- Creators ----------
  type C = { row: number; id: string; name: string; email: string; niche: string; sRaw: ReturnType<typeof cellValue>; mRaw: ReturnType<typeof cellValue> };
  const creators: C[] = [];
  if (cs) {
    for (const r of cs.rows) {
      creators.push({
        row: r.row,
        id: asText(r.get("creator_id")),
        name: asText(r.get("name")),
        email: asText(r.get("email")).toLowerCase(),
        niche: asText(r.get("niche")),
        sRaw: r.get("standard_fee"),
        mRaw: r.get("max_fee"),
      });
    }
  }
  const creatorById = new Map<string, C>();
  if (cs && has(cMissing, "creator_id")) {
    const firstRow = new Map<string, number>();
    for (const c of creators) {
      if (!c.id) {
        errors.push({ sheet: "Creators", row: c.row, message: `Creators row ${c.row}: creator_id is blank`, invite_ids: [] });
        continue;
      }
      if (firstRow.has(c.id)) {
        errors.push({ sheet: "Creators", row: c.row, message: `Duplicate creator_id ${c.id} (rows ${firstRow.get(c.id)} and ${c.row})`, invite_ids: [] });
        continue;
      }
      firstRow.set(c.id, c.row);
      creatorById.set(c.id, c);
    }
  }

  // ---------- Invitations ----------
  type I = { row: number; order: number; id: string; creatorId: string; campaign: string; deliverables: string; deadline: string; manager: string };
  const invites: I[] = [];
  if (is) {
    is.rows.forEach((r, idx) =>
      invites.push({
        row: r.row,
        order: idx + 1,
        id: asText(r.get("invite_id")),
        creatorId: asText(r.get("creator_id")),
        campaign: asText(r.get("campaign")),
        deliverables: asText(r.get("deliverables")),
        deadline: asDate(r.get("post_deadline")),
        manager: asText(r.get("manager_email")).toLowerCase(),
      }),
    );
    if (invites.length === 0) errors.push({ sheet: "Invitations", row: null, message: "No invitations to process.", invite_ids: [] });
  }

  const managerEmails: string[] = [];
  for (const inv of invites) if (isValidEmail(inv.manager) && !managerEmails.includes(inv.manager)) managerEmails.push(inv.manager);

  // invitations per creator (for attributing creator errors to invite IDs)
  const invitesOfCreator = (cid: string) => invites.filter((i) => i.creatorId === cid && i.id).map((i) => i.id);
  const invitedIds = new Set(invites.map((i) => i.creatorId).filter(Boolean));

  if (is) {
    const firstRow = new Map<string, number>();
    for (const inv of invites) {
      if (has(iMissing, "invite_id")) {
        if (!inv.id) {
          errors.push({ sheet: "Invitations", row: inv.row, message: `Invitations row ${inv.row}: invite_id is blank`, invite_ids: [] });
        } else if (firstRow.has(inv.id)) {
          errors.push({ sheet: "Invitations", row: inv.row, message: `Duplicate invite_id ${inv.id} (rows ${firstRow.get(inv.id)} and ${inv.row})`, invite_ids: [inv.id] });
        } else {
          firstRow.set(inv.id, inv.row);
        }
      }
      const label = inv.id ? `${inv.id} (row ${inv.row})` : `Invitations row ${inv.row}`;
      const ids = inv.id ? [inv.id] : [];
      if (has(iMissing, "creator_id") && cs && has(cMissing, "creator_id")) {
        if (!inv.creatorId) errors.push({ sheet: "Invitations", row: inv.row, message: `${label}: creator_id is blank`, invite_ids: ids });
        else if (!creatorById.has(inv.creatorId) && !creators.some((c) => c.id === inv.creatorId))
          errors.push({ sheet: "Invitations", row: inv.row, message: `${label}: creator ${inv.creatorId} is not on the Creators sheet`, invite_ids: ids });
      }
      if (has(iMissing, "manager_email")) {
        if (!inv.manager) errors.push({ sheet: "Invitations", row: inv.row, message: `${label}: missing manager email`, invite_ids: ids });
        else if (!isValidEmail(inv.manager)) errors.push({ sheet: "Invitations", row: inv.row, message: `${label}: invalid manager email "${inv.manager}"`, invite_ids: ids });
      }
    }
  }

  // creator-level checks
  if (cs) {
    for (const c of creators) {
      const who = `Creator ${c.id || "(no id)"} (row ${c.row})`;
      const ids = c.id ? invitesOfCreator(c.id) : [];
      if (has(cMissing, "email")) {
        if (!c.email) errors.push({ sheet: "Creators", row: c.row, message: `${who}: missing email`, invite_ids: ids });
        else if (!isValidEmail(c.email)) errors.push({ sheet: "Creators", row: c.row, message: `${who}: invalid email "${c.email}"`, invite_ids: ids });
      }
      if (!c.id || !invitedIds.has(c.id) || creatorById.get(c.id) !== c) continue; // fee checks: invited creators only
      const s = has(cMissing, "standard_fee") ? parseFee(c.sRaw) : null;
      const m = has(cMissing, "max_fee") ? parseFee(c.mRaw) : null;
      for (const [col, f] of [["standard_fee", s], ["max_fee", m]] as const) {
        if (!f) continue;
        if (f.kind === "blank") errors.push({ sheet: "Creators", row: c.row, message: `${who}: ${col} is blank`, invite_ids: ids });
        else if (f.kind === "nan") errors.push({ sheet: "Creators", row: c.row, message: `${who}: ${col} is not a number`, invite_ids: ids });
        else if (f.value < 0) errors.push({ sheet: "Creators", row: c.row, message: `${who}: ${col} is negative`, invite_ids: ids });
      }
      if (s?.kind === "ok" && m?.kind === "ok" && s.value >= 0 && m.value >= 0 && s.value > m.value)
        errors.push({ sheet: "Creators", row: c.row, message: `${who}: standard_fee ${s.value} is above max_fee ${m.value}`, invite_ids: ids });
    }
  }

  if (errors.length) return { ok: false, errors, managerEmails };

  const outCreators: CreatorRow[] = [...creatorById.values()].map((c) => ({
    row: c.row,
    creator_id: c.id,
    name: c.name,
    email: c.email,
    niche: c.niche,
    standard_fee: (parseFee(c.sRaw) as { value: number }).value ?? 0,
    max_fee: (parseFee(c.mRaw) as { value: number }).value ?? 0,
  }));
  const outInvites: InviteRow[] = invites.map((i) => ({
    row: i.row,
    order: i.order,
    invite_id: i.id,
    creator_id: i.creatorId,
    campaign: i.campaign,
    deliverables: i.deliverables,
    post_deadline: i.deadline,
    manager_email: i.manager,
  }));
  return { ok: true, creators: outCreators, invites: outInvites, managerEmails };
}

/** Subject for the file-error email: affected invitation IDs (sheet order, deduped) then the fixed text. */
export function fileErrorSubject(errors: FileError[]): string {
  const ids: string[] = [];
  for (const e of errors) for (const id of e.invite_ids) if (!ids.includes(id)) ids.push(id);
  const prefix = ids.map((id) => `[${id}]`).join("");
  return (prefix ? prefix + " " : "") + "Roster file error: nothing was sent to creators";
}
