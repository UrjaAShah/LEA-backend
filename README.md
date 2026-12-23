# LEA-backend

REST API and mailbox reader for the LEA desk, the bank's desk for mails from law enforcement authorities.

It reads a dedicated mailbox over IMAP, saves every mail in PostgreSQL, asks a pluggable classifier (Claude for now) whether the mail needs a reply, stores the whole mail and its attachments in a folder (or Google Drive), and records every step in an add-only, hash-chained audit trail. Staff sign in and read the mails on `LEA-frontend`.

The database schema lives in `LEA-database`; `prisma/schema.prisma` here is a copy of it.

## Setup

Needs Node.js 20+ and a database set up with LEA-database.

```bash
cp .env.example .env    # then fill it in (see below)
npm install
npx prisma generate
npm run dev             # http://localhost:3011/api/health
```

Settings in `.env`:

| Setting | What it is |
|---|---|
| `DATABASE_URL` | the LEA database |
| `JWT_SECRET` | at least 32 random characters; sign-ins are signed with it |
| `CORS_ORIGIN` | where LEA-frontend runs (default http://localhost:8081) |
| `LEA_INBOX_ENABLED` | `true` turns the mailbox reader on. Only one reader per mailbox. |
| `LEA_IMAP_*` | the mailbox; for Gmail, `LEA_IMAP_PASS` is an app password |
| `LEA_CLASSIFIER`, `ANTHROPIC_API_KEY` | the mail screen (`claude` or `none`) |
| `LEA_FILE_STORAGE`, `LEA_FILES_DIR` | where files go: `folder` under `LEA_FILES_DIR`, or `gdrive` |
| `LEA_BANK_DATABASE_URL` | read-only login to the bank's data, for draft replies (on the mock bank: `lea_bank_reader`) |
| `LEA_REPLY_MODEL` | the model that drafts replies (default `claude-opus-5-5`) |

Who may open the desk is set in `bank.config.json` (`leaDesk.visibleToRoles`). Restart after changing it.

## Draft replies

"Prepare reply" on a mail asks the model to read the mail and its attachments (PDFs, scanned images, Excel and Word files) and the bank's table descriptions, and to write one SQL query per item the authority asks for. The queries run read-only on `LEA_BANK_DATABASE_URL`. The model gets back only whether each query worked, its row count and its column names; it never sees the data. Each chosen query's rows become one Excel file, stored under `LEA/outgoing/<date>/<mail id>/`, and the model writes the covering letter. The draft is `lea_outgoing_mails` (one per mail); "Prepare again" replaces it, and the old draft stays in the audit trail.

Every query is recorded (`QUERY_RUN`: SQL and row count, never rows), then `DRAFT_CREATED` / `DRAFT_REGENERATED` (who asked, the letter, the queries) and `FILE_SAVED` per file. Sending is not built yet.

## API

| Method | Path | Auth | What it does |
|---|---|---|---|
| GET | /api/health | public | health check |
| POST | /api/auth/login | public | sign in: `{ email, password }` |
| POST | /api/auth/refresh | public | new access token: `{ refreshToken }` |
| POST | /api/auth/logout | public | revoke a refresh token |
| GET | /api/lea/status | staff | can this user see the desk; mailbox, storage and classifier state |
| GET | /api/lea/mails | desk | every mail, newest first, without bodies |
| GET | /api/lea/mails/:id | desk | one mail with its draft reply (recorded in the audit trail) |
| GET | /api/lea/mails/:id/files/:fileId | desk | download a stored file (recorded) |
| POST | /api/lea/mails/:id/reply | desk | prepare (or prepare again) the draft reply; takes up to a minute or two |
| GET | /api/lea/mails/:id/reply/files/:fileId | desk | download a reply's Excel file (recorded) |
| POST | /api/lea/inbox/check | desk | read the mailbox now |

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | start with auto-reload |
| `npm run build` / `npm start` | compile, run the compiled server |
| `npm test` | Jest tests (no database or mailbox needed) |
| `npm run lea:seed` | put test mails into the test mailbox (only test@eyoris.com); `-- --dry-run` writes .eml files instead |
| `npm run lea:drive-signin` | one-time Google sign-in for `LEA_FILE_STORAGE=gdrive` |
