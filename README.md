# Glowleaf Creator Outreach Agent

**Live app:** https://glowleaf-outreach-two.vercel.app

Glowleaf's brand manager uploads one Excel roster for a campaign. The app emails every invited creator an offer at their standard fee, reads their replies, negotiates only within the approved maximum, escalates any exclusivity or ad-rights request to the manager, and, once every invitation is closed, sends the manager one summary email.

- **Email:** a Gmail account connected with OAuth (Gmail API), which sends and reads.
- **AI:** Gemini labels each reply and drafts email wording. Code, not the AI, decides every rule, fee and status.
- **Database:** Neon Postgres.
- **Hosting:** Next.js on Vercel.

## Input format

One `.xlsx` file with two sheets. Sheet names and headers are matched ignoring case and surrounding spaces. Extra columns and fully empty rows are ignored.

**Sheet `Creators`**

| creator_id | name | email | niche | standard_fee | max_fee |
|---|---|---|---|---|---|
| C001 | Riya Kapoor | riya.kapoor@example.com | Skincare | 10000 | 14000 |

**Sheet `Invitations`**

| invite_id | creator_id | campaign | deliverables | post_deadline | manager_email |
|---|---|---|---|---|---|
| INV-001 | C001 | Glow Serum Launch | 1 Reel and 2 Stories | 2026-12-15 | manager@example.com |

- Only creators listed on the **Invitations** sheet are emailed.
- Fees can be numbers or numeric text (`10000`, `10,000`).
- `post_deadline` can be text (`2026-12-15`) or a real Excel date.

The whole file is checked first: missing sheet or column, no invitations, blank or duplicate IDs, an invitation for an unknown creator, a missing or invalid creator or manager email, a fee that isn't a number or is negative, or a standard fee above the max fee. If any check fails, every error is shown, the error list is emailed to the managers found in the file, and **nothing is sent to creators**.

## How to test

1. Open the live app. In the sidebar, choose **Upload roster**, pick the `.xlsx` and click **Upload & send offers**. Sample files are in [`tests/files`](tests/files): `00`, `01` and `12` are valid, and every `V*` file must be rejected.
2. Or use the API, with the multipart form field `file`:

   ```bash
   curl -F "file=@tests/files/00_official_template.xlsx" https://glowleaf-outreach-two.vercel.app/api/upload
   ```

   The response is `200 {"status":"accepted","upload_id":…,"invites":[…]}` or `400 {"status":"rejected","errors":[…]}`.
3. Reply to an offer from the creator's inbox. The next check reads the reply and applies the rules. Watch **Overview**, **Mail** and **Activity log**.

### API

| Method | Path | What it does |
|---|---|---|
| POST | `/api/upload` | Upload a roster (form field `file`) |
| GET | `/api/uploads/:id` | Statuses and summary lines for one upload |
| GET / POST | `/api/tick` | Runs one check: read the inbox, apply the rules, run the timers, send summaries. Safe to call any number of times. |
| POST | `/api/admin/reset` | Header `x-admin-key: <ADMIN_KEY>`. Clears all uploads and the do-not-email list. |
| GET | `/api/gmail/connect` | Connects the sending Gmail account |

## Summary email

Subject: `Creator outreach summary`. One email per manager, sent once every invitation in the upload is closed. It has one line per invitation, in sheet order:

```
INV-001 | CONFIRMED | 12000
INV-002 | DECLINED | -
INV-003 | NO_RESPONSE | -
INV-004 | ESCALATED | -
```

There are only four statuses: `CONFIRMED`, `DECLINED`, `NO_RESPONSE` and `ESCALATED`. A fee appears only on CONFIRMED lines.

## Checks run every minute

`/api/tick` is called **every minute by an external pinger (cron-job.org)**, so replies, reminders (after `REMINDER_MINUTES`, default 30) and no-response timeouts (`NO_RESPONSE_MINUTES` after the reminder, default 60) are handled even when nobody has the page open. The dashboard also runs a check every 20 seconds while it's open. A database lock makes sure two checks never send the same email twice.

## Environment variables

See [`.env.example`](.env.example). Keys live only in Vercel and in a local `.env.local`, never in this repo.

## Local tests

```bash
npm run test:files   # every test file is accepted or rejected as expected
npm run test:unit    # rules, reply parsing, AI-draft checks
npm run test:e2e     # full flow with fake Gmail/Gemini (clears the database it points at: use a test branch)
```
