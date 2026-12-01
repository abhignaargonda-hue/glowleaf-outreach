import { google, gmail_v1 } from "googleapis";
import { dbConfigured, getSetting, setSetting } from "./db";
import { stripQuoted } from "./text";

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.modify",
];

export const NOT_CONNECTED_MESSAGE = "Gmail not connected: open /api/gmail/connect";

/* Test double (set only by scripts/ test runners, never by the app). */
export type FakeGmail = {
  address: string;
  send(input: SendInput): Promise<SendResult>;
  list(query: string, max: number): Promise<{ id: string; threadId: string }[]>;
  get(id: string): Promise<InboxMessage>;
};
let fake: FakeGmail | null = null;
export function useFakeGmail(f: FakeGmail | null) {
  fake = f;
}

export function googleConfigured(): boolean {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && redirectUri());
}

function redirectUri(): string {
  if (process.env.GOOGLE_REDIRECT_URI) return process.env.GOOGLE_REDIRECT_URI;
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/$/, "") + "/api/gmail/callback";
  return "";
}

export function oauthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri(),
  );
}

export function consentUrl(): string {
  return oauthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: GMAIL_SCOPES,
  });
}

/** Exchanges the OAuth code, stores the refresh token in Neon, returns the connected address. */
export async function completeConnect(code: string): Promise<string> {
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error("Google did not return a refresh token. Open /api/gmail/connect again.");
  }
  client.setCredentials(tokens);
  const gmail = google.gmail({ version: "v1", auth: client });
  const profile = await gmail.users.getProfile({ userId: "me" });
  const address = (profile.data.emailAddress ?? "").toLowerCase();
  await setSetting("gmail_refresh_token", tokens.refresh_token);
  await setSetting("gmail_address", address);
  return address;
}

export type GmailStatus = { connected: boolean; address: string | null; message: string };

export async function gmailStatus(): Promise<GmailStatus> {
  if (fake) return { connected: true, address: fake.address, message: `Gmail connected: ${fake.address} (test double)` };
  if (!dbConfigured()) return { connected: false, address: null, message: "Database not configured: DATABASE_URL is not set" };
  if (!googleConfigured()) return { connected: false, address: null, message: `${NOT_CONNECTED_MESSAGE} (Google OAuth keys are not set yet)` };
  try {
    const token = await getSetting("gmail_refresh_token");
    const address = await getSetting("gmail_address");
    if (!token) return { connected: false, address: null, message: NOT_CONNECTED_MESSAGE };
    return { connected: true, address, message: `Gmail connected: ${address}` };
  } catch (e) {
    return { connected: false, address: null, message: `Database error: ${(e as Error).message}` };
  }
}

/** Returns an authorised Gmail client plus our own address, or throws NOT_CONNECTED_MESSAGE. */
export async function gmailClient(): Promise<{ gmail: gmail_v1.Gmail; address: string }> {
  if (!googleConfigured()) throw new Error(NOT_CONNECTED_MESSAGE);
  const token = await getSetting("gmail_refresh_token");
  const address = (await getSetting("gmail_address")) ?? "";
  if (!token) throw new Error(NOT_CONNECTED_MESSAGE);
  const client = oauthClient();
  client.setCredentials({ refresh_token: token });
  return { gmail: google.gmail({ version: "v1", auth: client }), address };
}

function encodeHeader(value: string): string {
  // RFC 2047 encoded-word so non-ASCII subjects (e.g. ₹) survive.
  return /^[\x20-\x7E]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export type SendInput = {
  to: string;
  subject: string;
  body: string;
  threadId?: string | null;
  inReplyTo?: string | null; // RFC Message-ID of the message we follow up on
};

export type SendResult = { gmailId: string; threadId: string; messageId: string | null };

export async function sendEmail(input: SendInput): Promise<SendResult> {
  if (fake) return fake.send(input);
  const { gmail, address } = await gmailClient();
  const headers = [
    `From: "Glowleaf Partnerships" <${address}>`,
    `To: ${input.to}`,
    `Subject: ${encodeHeader(input.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`);
  }
  const raw = headers.join("\r\n") + "\r\n\r\n" + Buffer.from(input.body, "utf8").toString("base64");
  const res = await gmail.users.messages.send({
    userId: "me",
    requestBody: {
      raw: Buffer.from(raw, "utf8").toString("base64url"),
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
  });
  const gmailId = res.data.id ?? "";
  const threadId = res.data.threadId ?? "";
  let messageId: string | null = null;
  try {
    const meta = await gmail.users.messages.get({ userId: "me", id: gmailId, format: "metadata", metadataHeaders: ["Message-ID"] });
    messageId = header(meta.data, "Message-ID");
  } catch {
    /* Message-ID is only needed for threading headers; threadId still keeps the thread. */
  }
  return { gmailId, threadId, messageId };
}

function header(msg: gmail_v1.Schema$Message, name: string): string | null {
  const h = msg.payload?.headers?.find((x) => (x.name ?? "").toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

function decode(data?: string | null): string {
  return data ? Buffer.from(data, "base64url").toString("utf8") : "";
}

function htmlToText(html: string): string {
  return html
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")
    .replace(/<div class="gmail_quote[\s\S]*$/i, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

/** Plain-text body of a message (text/plain preferred, else text/html converted). */
export function bodyText(msg: gmail_v1.Schema$Message): string {
  let plain = "";
  let html = "";
  const walk = (part?: gmail_v1.Schema$MessagePart) => {
    if (!part) return;
    if (part.mimeType === "text/plain" && !plain) plain = decode(part.body?.data);
    else if (part.mimeType === "text/html" && !html) html = decode(part.body?.data);
    part.parts?.forEach(walk);
  };
  walk(msg.payload);
  return plain || htmlToText(html);
}

function emailOf(from: string): string {
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1] : from).trim().toLowerCase();
}

export type InboxMessage = {
  gmailId: string;
  threadId: string;
  date: string;
  dateMs: number;
  from: string;
  fromEmail: string;
  subject: string;
  rfcMessageId: string | null;
  text: string; // quoted history stripped
  labelIds?: string[];
};

/** Message ids matching a Gmail search query (paginated, newest first). */
export async function listMessageIds(query: string, max = 200, includeSpamTrash = false): Promise<{ id: string; threadId: string }[]> {
  if (fake) return fake.list(query, max);
  const { gmail } = await gmailClient();
  const out: { id: string; threadId: string }[] = [];
  let pageToken: string | undefined;
  do {
    const res = await gmail.users.messages.list({ userId: "me", q: query, maxResults: Math.min(100, max - out.length), pageToken, includeSpamTrash });
    for (const m of res.data.messages ?? []) out.push({ id: m.id!, threadId: m.threadId! });
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && out.length < max);
  return out;
}

export async function getMessage(id: string): Promise<InboxMessage> {
  if (fake) return fake.get(id);
  const { gmail } = await gmailClient();
  const full = await gmail.users.messages.get({ userId: "me", id, format: "full" });
  const from = header(full.data, "From") ?? "";
  const dateMs = Number(full.data.internalDate ?? 0);
  return {
    gmailId: full.data.id ?? id,
    threadId: full.data.threadId ?? "",
    date: new Date(dateMs).toISOString(),
    dateMs,
    from,
    fromEmail: emailOf(from),
    subject: header(full.data, "Subject") ?? "",
    rfcMessageId: header(full.data, "Message-ID") ?? header(full.data, "Message-Id"),
    labelIds: full.data.labelIds ?? [],
    text: stripQuoted(bodyText(full.data)),
  };
}

/** Moves a message out of Spam into the inbox. */
export async function moveSpamToInbox(id: string): Promise<void> {
  if (fake) return;
  const { gmail } = await gmailClient();
  await gmail.users.messages.modify({ userId: "me", id, requestBody: { removeLabelIds: ["SPAM"], addLabelIds: ["INBOX"] } });
}

/** Latest messages received (not sent by our own address). Used by /api/debug/inbox. */
export async function listReplies(max = 10, query = "in:inbox"): Promise<InboxMessage[]> {
  const { address } = await gmailClient();
  const ids = await listMessageIds(`${query} -from:me`, max * 2);
  const out: InboxMessage[] = [];
  for (const m of ids) {
    if (out.length >= max) break;
    const msg = await getMessage(m.id);
    if (msg.fromEmail === address.toLowerCase()) continue;
    out.push(msg);
  }
  return out;
}
