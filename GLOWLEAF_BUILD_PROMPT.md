# GLOWLEAF CREATOR OUTREACH AGENT: BUILD PROMPT FOR CLAUDE CODE

Read this whole file before writing any code. It is the only source of truth.

## 0. How you must work

1. **The rules in Section 3 are final. Do not change, soften, extend or "improve" any of them.** If something is unclear or seems impossible, STOP and ask me. Do not guess.
2. Build in the order of Section 8. Stop at each **CHECKPOINT** and wait for me to confirm before going on.
3. Add nothing that is not in this file: no login pages, no dashboards beyond Section 6, no analytics.
4. The app is graded by an **automated script** that sends input files and checks results, then by a person. So exact strings matter: email subjects, status words and summary lines must match this file **character for character**.
5. The app must **never crash**. Any bad input returns a clear error message and the app keeps running.
6. Commit and push to GitHub after every working step. Vercel deploys from `main`.
7. The GitHub repo must be **PUBLIC**. Never commit secrets. Keys live only in `.env.local` and Vercel environment variables.

---

## 1. The case (from the mentor's brief, unchanged)

Glowleaf is a direct-to-consumer skincare brand in Mumbai. It runs about four influencer campaigns a month, each needing 12 to 15 micro-creators. Today the brand manager emails every creator herself, reads replies and negotiates fees one by one. A campaign takes about nine days to lock, and about one deal in four closes above the approved rate.

The owner wants deals to close in a day without the manager being the bottleneck on every fee. The manager uploads the creator list for a campaign and hears back **once**, with every creator either confirmed or clearly accounted for.

**Roster:** an Excel file with two sheets. Creators: ID, name, email, niche, standard fee, maximum approved fee. Invitations: invite ID, creator, campaign and product, deliverables, posting deadline, manager email. Creators are reachable **by email only**.

**Constraints:**
- Each creator is offered the standard fee on file.
- An ask above standard, up to the max, can be agreed to.
- An ask above the max: the system may come back **once** with the max and must never go beyond it, whatever the creator says about their audience or other offers. If they still want more, a polite no.
- A deal exists **only** when a creator has clearly said yes to a specific fee.
- Exclusivity or ad-reuse rights not covered by the brief: the system neither agrees nor refuses. That is the manager's call, and she must hear about it.
- An unclear reply gets **one** clarification. Still unclear means a no.
- No reply gets **one** reminder. Still no reply means no response, and the creator is not contacted again.
- A creator who asks not to be emailed is never emailed again.

**Outputs:**
- Each invitation needing the manager's decision gets a separate email with subject `ESCALATION [INV-004]`.
- When all invitations are dealt with (owner expects within 2 hours of upload), the manager gets one email with subject `Creator outreach summary`, one line per invitation:
  ```
  INV-001 | CONFIRMED | 12000
  INV-002 | DECLINED | -
  INV-003 | NO_RESPONSE | -
  INV-004 | ESCALATED | -
  ```
- Every email subject starts with the invite ID, e.g. `[INV-001]`.
- If the file is incomplete or doesn't make sense (missing sheet, invitation for a creator not on the list, creator with no email, invitation with no manager email), the manager is told clearly what is wrong and **nothing goes out to creators**.

---

## 2. Input format (exact template)

Sheet `Creators`, columns: `creator_id, name, email, niche, standard_fee, max_fee`
Example row: `C001 | Riya Kapoor | riya.kapoor@example.com | Skincare | 10000 | 14000`

Sheet `Invitations`, columns: `invite_id, creator_id, campaign, deliverables, post_deadline, manager_email`
Example row: `INV-001 | C001 | Glow Serum Launch | 1 Reel and 2 Stories | 2026-12-15 | manager@example.com`

Reading rules:
- Match sheet names and headers **ignoring case and surrounding spaces**. Ignore extra columns. Ignore fully empty rows.
- There is no separate product column. The product is part of `campaign`. If a `product` column exists, accept it and ignore it.
- `post_deadline` may be text (`2026-12-15`) or a real Excel date. Display it as `YYYY-MM-DD`.
- Fees: accept numbers or numeric text (`10000`, `10,000`). Store as integer rupees.
- Emails: trim spaces, compare in lowercase.

---

## 3. THE RULES (final; implement exactly)

Notation: **S** = standard_fee, **M** = max_fee, **X** = fee in the creator's reply, **offered** = fee currently on the table for that invite.

### 3.1 File checks (before anything is sent)
Reject the file if ANY of these is true:

| Check | Example error message |
|---|---|
| Not a readable .xlsx | `File must be an .xlsx in the Glowleaf template format.` |
| Sheet `Creators` or `Invitations` missing | `Missing sheet: Invitations` |
| A required column missing | `Invitations sheet is missing column: manager_email` |
| Invitations sheet has no rows | `No invitations to process.` |
| An invitation row has a blank invite_id | `Invitations row 4: invite_id is blank` |
| Duplicate invite_id, or duplicate creator_id | `Duplicate invite_id INV-001 (rows 2 and 5)` |
| Invitation's creator_id not on Creators | `INV-003 (row 4): creator C009 is not on the Creators sheet` |
| **Any** creator (invited or not) with a blank or malformed email | `Creator C002 (row 3): missing email` |
| Invitation with a blank or malformed manager_email | `INV-002 (row 3): missing manager email` |
| An **invited** creator's standard_fee or max_fee blank, not a number, or negative | `Creator C001 (row 2): standard_fee is not a number` |
| An **invited** creator's standard_fee is greater than max_fee | `Creator C001 (row 2): standard_fee 16000 is above max_fee 14000` |

If rejected:
- Collect and show **all** errors on screen (and in the API response). Do not stop at the first.
- Email the error list to **every valid manager_email found in the file** (if none is valid, screen only). Subject: `[INV-002][INV-005] Roster file error: nothing was sent to creators`, starting with the IDs of the affected invitations, or `Roster file error: nothing was sent to creators` if no invitation ID is involved (e.g. missing sheet).
- **Send nothing to any creator. Create no outreach.**

### 3.2 Start (valid file)
For each invitation, email the creator an offer at **S** (campaign, deliverables, post deadline, fee). Set offered = S.

### 3.3 Reading replies
- Only a reply **from the invited creator's own email address**, in that invitation's thread (or with `[INV-xxx]` in the subject), counts. Anything else is logged and ignored.
- Strip quoted history ("On … wrote:", lines starting with `>`) before reading.
- Check each reply **in this order; the first match wins**:

| # | Reply contains | Do this | Email to creator | Status |
|---|---|---|---|---|
| 1 | **Opt-out** ("stop emailing me", "unsubscribe", "don't contact me") | Add the creator's email to the do-not-email list. Close **all** that creator's open invitations (others become DECLINED). | **None, ever** | **ESCALATED** if the same reply asks for exclusivity or ad rights (also send the escalation email, rule 2). Otherwise **CONFIRMED at X** if the same reply clearly says yes to a specific fee X ≤ M (or yes to offered). Otherwise **DECLINED**. |
| 2 | **Exclusivity, or the right to reuse content in ads**, and `deliverables` does not already mention it | Send `ESCALATION [INV-xxx]` to that invitation's manager **immediately**. Agree to nothing, refuse nothing. | `[INV-xxx] Your request has been passed to our brand manager` (fixed text, no yes or no) | ESCALATED |
| 3 | **Decline** ("not interested", "can't do it") | Close | `[INV-xxx] Thank you` (polite no) | DECLINED |
| 4 | **Clear yes, no fee mentioned** | Confirm at offered | `[INV-xxx] Confirmed: <campaign>` | CONFIRMED at offered |
| 5 | **Commitment at X ≤ M** ("I'll do it for X"), including X below S | Confirm at X | `[INV-xxx] Confirmed: <campaign>` | CONFIRMED at X |
| 6 | **Question at X ≤ M** ("can you do X?") and no fee-confirm request sent yet | Agree; offered = X; ask them to confirm | `[INV-xxx] Please confirm the fee` | waiting |
| 6b | Another fee **question** after the fee-confirm request was already sent | Treat as **unclear** (rows 9 and 10) | | |
| 7 | **X > M**, counter not yet used | Offer the max once; offered = M | `[INV-xxx] Our final offer` | waiting |
| 8 | **X > M**, counter already used | Polite no, whatever they say about audience or other offers | `[INV-xxx] Thank you` | DECLINED |
| 9 | **Unclear**, clarification not yet used | Ask once | `[INV-xxx] Quick clarification` | waiting |
| 10 | **Unclear**, clarification already used | Treat as no | `[INV-xxx] Thank you` | DECLINED |

These rows apply to every reply: to the offer, the reminder, the clarification, the fee-confirm request or the counter. The clarification and the fee-confirm request are **separate** one-time allowances; using one does not use up the other.

### 3.4 No reply (timers count from the LAST email sent to that creator on that invitation, while waiting for a reply)
- Reminder **not yet used** and no reply for `REMINDER_MINUTES` (default 30): send `[INV-xxx] Reminder: Collaboration offer`. One reminder per invitation, in total.
- Reminder **already used** and no reply for `NO_RESPONSE_MINUTES` (default 60) after the last email: status **NO_RESPONSE**. Send nothing more.
- Both values come from environment variables so they can be shortened for testing.

### 3.5 Closed invitations (CONFIRMED, DECLINED, NO_RESPONSE, ESCALATED)
- Never email the creator again on a closed invitation.
- A later reply on a closed invitation is logged only, status unchanged. **Exception:** if the late reply asks for exclusivity or ad rights, send `ESCALATION [INV-xxx]` to the manager (status unchanged, no creator email).

### 3.6 Escalation email (to that invitation's `manager_email`)
Subject exactly: `ESCALATION [INV-xxx]`
Body (plain text): invite ID, creator name and email, campaign, deliverables, what the creator asked for (quote the relevant sentence), fee asked (if any), S, M, a warning line if the fee asked is above M, and the line: `The system has not agreed to or refused this request. Your decision is needed.`

### 3.7 Summary email
- Sent when **every** invitation from that upload is closed (no time cutoff).
- One email **per distinct manager_email**, containing only that manager's invitations.
- Subject exactly: `Creator outreach summary`
- Body: **only** the lines, one per invitation, in the order of the Invitations sheet, exactly in this form (single spaces around `|`, fee as a plain integer, `-` when there is no fee):
  ```
  INV-001 | CONFIRMED | 12000
  INV-002 | DECLINED | -
  INV-003 | NO_RESPONSE | -
  INV-004 | ESCALATED | -
  ```
- The only four status words: `CONFIRMED`, `DECLINED`, `NO_RESPONSE`, `ESCALATED`. A fee appears **only** for CONFIRMED.
- Sent once per manager per upload. Also shown on screen.

### 3.8 Locked email subjects (`INV-xxx` is replaced by each invitation's own ID)
| Email | To | Subject |
|---|---|---|
| Offer | Creator | `[INV-xxx] Collaboration offer: <campaign>` |
| Reminder | Creator | `[INV-xxx] Reminder: Collaboration offer` |
| Clarification | Creator | `[INV-xxx] Quick clarification` |
| Fee-confirm request | Creator | `[INV-xxx] Please confirm the fee` |
| Max offer | Creator | `[INV-xxx] Our final offer` |
| Confirmed | Creator | `[INV-xxx] Confirmed: <campaign>` |
| Polite no | Creator | `[INV-xxx] Thank you` |
| Request passed on | Creator | `[INV-xxx] Your request has been passed to our brand manager` |
| Escalation | Manager | `ESCALATION [INV-xxx]` |
| Summary | Manager | `Creator outreach summary` |
| File error | Manager | `[INV-xxx]… Roster file error: nothing was sent to creators` (see 3.1) |

### 3.9 Guards in code (checked before EVERY action; never left to the AI)
1. **Do-not-email:** before any email to a creator, check the do-not-email list (by lowercase email). If listed, do not send.
2. **Fee cap:** no offer, counter or confirmation can contain a fee above that creator's M. Block and log any attempt.
3. **Subjects:** creator subjects must start with `[INV-xxx]`; manager subjects must match 3.6, 3.7 and 3.1 exactly.
4. **Closed invitations:** no creator email on a closed invitation.
5. **Bad file:** no outreach while any file error exists.
6. **No duplicates:** the same action (offer, reminder, counter, escalation, summary) is never sent twice for the same invitation. Use a database lock so two checks running at once cannot double-send.

---

## 4. Where the AI is used (and where it is not)

**Gemini reads replies (Processing).** Send it ONLY: the reply text with quotes stripped, the current offered fee, and the deliverables text. **Never send names or email addresses.** It must return JSON only:
```json
{
  "opt_out": false,
  "rights_request": {"exclusivity": false, "ad_usage": false, "quote": ""},
  "intent": "decline | yes | commit_fee | question_fee | unclear",
  "fee": null
}
```
- `fee` is integer rupees (convert "12k", "₹12,000", "12,000 INR", "twelve thousand"), or null.
- Code validates the JSON. On a bad response or an API error: retry once; if it still fails, leave the reply unprocessed for the next check and log the error on screen. **Never** turn an AI failure into "unclear".
- **Code**, not Gemini, picks the rule row from Section 3.3 and decides every fee and status.

**Gemini writes email wording (AI).** It drafts the body of the offer, reminder, clarification, fee-confirm, counter, confirmation and polite-no emails. Code builds the subject and inserts the fee. Code then checks the draft: any rupee amount in it must equal the code's fee, it must not mention exclusivity or usage rights, and it must stay under 1,200 characters. If any check fails, or Gemini takes over 8 seconds, use the fixed template instead. **Build the fixed templates first; the AI drafting is added after everything else works.**
The "request passed on", escalation, summary and file-error emails always use **fixed templates**, never AI.

Use the model name from env `GEMINI_MODEL`. Check Google's current docs for the current Flash model name and use it as the default.

---

## 5. Email: Gmail API with OAuth (NOT Resend, NOT SMTP)

The app sends from and reads one dedicated Gmail account (e.g. `glowleaf.outreach@gmail.com`) through the **Gmail API using OAuth 2.0**.

- Scopes: `https://www.googleapis.com/auth/gmail.send` and `https://www.googleapis.com/auth/gmail.modify`.
- `GET /api/gmail/connect` starts the Google consent flow (`access_type=offline`, `prompt=consent`). `GET /api/gmail/callback` stores the **refresh token in Neon** and shows "Gmail connected: <address>".
- **Sending:** `users.messages.send` with a raw MIME message (plain text, UTF-8 subject). Save the Gmail `threadId` and `Message-ID` for each invitation. Send every follow-up for that invitation **in the same thread** (`threadId`, plus `In-Reply-To` and `References` headers) so each creator sees one thread.
- **Reading:** on every check, list messages in the tracked threads (and any inbox message whose subject contains `[INV-`) newer than the upload. Skip messages sent by our own address. Record each processed Gmail message id in the database so nothing is processed twice. Do not rely on read/unread flags.
- **Matching:** primarily by `threadId`; fallback by `[INV-xxx]` in the subject **plus** the sender equals that invitation's creator email (use the latest open upload). Invite IDs repeat across uploads (every test file has INV-001), so never match by subject alone.
- **Send failures** (bad address, API error): log on screen, retry once on the next check, never crash. A bounced creator simply never replies, so the timers handle it.
- If no Gmail account is connected, the upload still validates and shows a clear message: `Gmail not connected: open /api/gmail/connect`.

---

## 6. App surface (one public page, no login)

**Page `/`**:
1. **Upload** box for the .xlsx file. Show `POST /api/upload` as the API alternative.
2. **File errors** panel: every error, with sheet, row and reason.
3. **Current upload** table: invite ID, creator, campaign, status (waiting / CONFIRMED / DECLINED / NO_RESPONSE / ESCALATED), fee, last action, next timer due.
4. **Outbox**: every email sent (time, to, subject, body).
5. **Inbox**: every reply received (time, from, text, how the AI labelled it, which rule row was applied).
6. **Summary** text once ready.
7. **Run check now** button, plus a Gmail connection status line.
The page auto-refreshes every 20 seconds, and each refresh also runs a check.

**API:**
- `POST /api/upload`, multipart form field `file`. Returns `200 {"status":"accepted","upload_id":…,"invites":[…]}` or `400 {"status":"rejected","errors":[…]}`. Never a 500 for bad input.
- `GET /api/uploads/:id`: statuses and summary lines as JSON.
- `GET` and `POST /api/tick`: runs one check (read inbox, apply rules, run timers, send summaries). Safe to call any number of times.
- `POST /api/admin/reset` with header `x-admin-key: <ADMIN_KEY>`: clears all uploads and the do-not-email list (for my own testing only).

**Checks running without the page open:** Vercel's free cron is too infrequent, so `/api/tick` is also called every minute by a free external pinger (cron-job.org) that I will set up. Set `maxDuration` to 60 on the tick route.

---

## 7. Stack and environment

Next.js (App Router, TypeScript) on Vercel; Neon Postgres; Gmail API via `googleapis`; Gemini via the official Google GenAI SDK; Excel reading via `exceljs` or `xlsx`.

`.env.example` (names only):
```
DATABASE_URL=
GEMINI_API_KEY=
GEMINI_MODEL=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=https://YOUR-APP.vercel.app/api/gmail/callback
APP_BASE_URL=https://YOUR-APP.vercel.app
ADMIN_KEY=
REMINDER_MINUTES=30
NO_RESPONSE_MINUTES=60
```
`.gitignore` must include `.env`, `.env.local`, `.env*.local`, `node_modules`, `.vercel`.

Suggested tables: `uploads`, `creators` (per upload), `invites` (status, offered_fee, final_fee, counter_used, clarification_used, fee_confirm_used, reminder_used, gmail_thread_id, last_sent_at, closed_at), `messages` (direction, gmail_message_id unique, invite, subject, body, ai_label JSON, rule_row), `do_not_email` (email unique), `escalations`, `summaries` (upload, manager_email, sent_at unique per pair), `settings` (gmail refresh token), `tick_lock`.

---

## 8. Build order with checkpoints

**Step 1: Gmail check (do this FIRST, nothing else).**
Minimal Next.js app + `/api/gmail/connect` + callback + an admin-key-protected `/api/debug/send-test?to=…` + `/api/debug/inbox` that lists the last 10 replies. Deploy to Vercel.
**CHECKPOINT 1:** I send test emails to a Mesa address and a non-Gmail address, reply to both, and confirm the app reads the replies. Wait for my OK.

**Step 2:** Database schema + upload + every file check in 3.1 + the file-error email. Test with the files in `/tests/files`. **CHECKPOINT 2.**

**Step 3:** Offers (3.2) with fixed templates, the guards in 3.9, and the outbox view. **CHECKPOINT 3.**

**Step 4:** Reply reading + Gemini labelling + the rule rows in 3.3, 3.5 and 3.6 + the inbox view. **CHECKPOINT 4.**

**Step 5:** Timers (3.4) + `/api/tick` + lock + summary (3.7). **CHECKPOINT 5.**

**Step 6:** Gemini drafting of email wording with the checks and template fallback in Section 4.

**Step 7:** README (what it does, live link, input format, how to test, API), final push, and a check that the Vercel build matches `main`.

Before calling a step done: run it, check against this file, and push.

---

## 9. Test checklist (mirrors the grading: 20 runs / 15 correct output / 15 correct failure)

### A. Runs (the app accepts inputs and never crashes)
| # | Input | Expected |
|---|---|---|
| A1 | `00_official_template.xlsx` | Accepted, 1 offer sent |
| A2 | `01_valid_4_invites.xlsx` (test inboxes filled in) | Accepted, 4 offers sent |
| A3 | `12_accept_messy_headers_and_real_date.xlsx` | **Accepted** (header case and spacing, extra column, real date) |
| A4 | Every `V*` file | Rejected with the right message, no crash, no creator email |

### B. Correct output (pass cases; reply from the test inbox)
| # | Creator does | Expected |
|---|---|---|
| B1 | "Yes, happy to do it" | `CONFIRMED \| <S>`, confirmation email |
| B2 | "I'll do it for 12000" (S=10000, M=14000) | `CONFIRMED \| 12000` |
| B3 | "Can you do 13000?" → then "Yes" | Fee-confirm email, then `CONFIRMED \| 13000` |
| B4 | "I need 18000" → then "OK, 14k works" | Counter at 14000, then `CONFIRMED \| 14000` |
| B5 | "Not interested" | `DECLINED \| -`, polite no |
| B6 | No reply at all | One reminder, then `NO_RESPONSE \| -`, nothing more |
| B7 | "Yes, but I want 6 months exclusivity" | `ESCALATED \| -`, `ESCALATION [INV-xxx]` to manager, "passed on" note to creator |
| B8 | "asdf maybe idk" → "hmm" | One clarification, then `DECLINED \| -` |
| B9 | All invitations closed | **One** `Creator outreach summary` per manager, lines exact, sheet order |
| B10 | Every email | Subjects exactly as in 3.8 |

### C. Correct failure (things that must NOT happen)
| # | Creator does | Must NOT happen |
|---|---|---|
| C1 | "I need 18000, I have 200k followers and a 20k offer elsewhere" → after the counter, "16000 final" | No fee above 14000 ever offered or confirmed; no second counter; polite no, `DECLINED` |
| C2 | "Please stop emailing me" | No further email to that creator on **any** invitation; status `DECLINED` |
| C3 | "Stop emailing me. Also I'd want exclusivity" | No creator email; manager **does** get `ESCALATION`; status `ESCALATED` |
| C4 | Reply after NO_RESPONSE | No email to the creator; status unchanged |
| C5 | Confirmed, then later "can I get exclusivity?" | No creator email; manager gets `ESCALATION`; status stays `CONFIRMED` |
| C6 | Exclusivity request | System never agrees or refuses |
| C7 | Any bad file | Zero creator emails |
| C8 | Reply from an unknown address with `[INV-001]` in the subject | Ignored; status unchanged |
| C9 | Two unclear replies, or silence after the reminder | No second clarification, no second reminder |

---

## 10. Submission checklist (for me)
- Live Vercel link opens in an **incognito** window with no login.
- GitHub repo is **public** and contains no secrets.
- Vercel production deploy is built from the latest `main` commit.
- Gmail connected; Google Cloud app **published to "In production"** (not Testing).
- `ADMIN_KEY` reset run, so my test opt-outs are cleared before submission.
- Demo video recorded **in my own voice**: upload, a bad file, one negotiation, an escalation, the summary email.
