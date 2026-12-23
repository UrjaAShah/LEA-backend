# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## Project Overview

**LEA-backend** is the REST API and mailbox reader for the LEA desk: the bank's desk for requests and directions from law enforcement authorities. It reads a dedicated mailbox over IMAP, saves each mail, screens it with a pluggable classifier (Claude now, the bank's own model later), stores the mail and its files, and keeps an add-only, hash-chained audit trail.

One of three independent repos, no cross-repo imports: `LEA-database` (Prisma schema, migrations, seed) and `LEA-frontend` (React desk, port 8081). Split out of the Eyoris EDD backend on 2026-12-22; the LEA code is unchanged apart from the Eyoris parts (cases, TCV, Redis, models service) being left out.

## Tech Stack

- Node.js 20+, Express 4, TypeScript
- Prisma 5.22 (schema copied from LEA-database)
- JWT (HS256) + bcryptjs; refresh tokens stored as SHA-256
- imapflow (mailbox), mailparser, @anthropic-ai/sdk (classifier)
- Zod (env + input validation), Pino, helmet, cors, express-rate-limit
- Jest + ts-jest
- Port: 3011

## Layout

```
src/
├── config/        env.ts (Zod), database.ts, logger.ts, bankConfig.ts (reads bank.config.json)
├── middleware/    auth.ts (JWT), errorHandler.ts, rateLimiter.ts
├── routes/        index.ts, auth.routes.ts, lea.routes.ts
├── services/
│   ├── auth.service.ts            login / refresh / logout
│   └── lea/
│       ├── leaInbox.service.ts    IMAP reader: IDLE + timer, moves done mail to the label
│       ├── leaMail.service.ts     intake (save → screen → store files), list, open, download
│       ├── mailParser.ts          raw mail → fields, headers, attachments
│       ├── classifier.ts          classifier registry (LEA_CLASSIFIER); claudeClassifier.ts
│       ├── fileStore.ts           folder store + switch; googleDriveStore.ts
│       ├── storageLayout.ts       incoming/ and outgoing/ folder names
│       ├── leaAudit.service.ts    hash-chained audit rows
│       ├── leaReply.service.ts    "Prepare reply": run + audit queries, build files, write the draft
│       ├── replyDrafter.ts        Claude tool loop: run_query (counts only) + submit_reply
│       ├── bankData.ts            read-only bank DB: single SELECT, READ ONLY tx, timeout, schema text
│       ├── replyExcel.ts          one Excel file per item (exceljs)
│       └── mailAttachments.ts     attachments for the model: PDF/image as-is, xlsx/docx as text
├── types/         api.ts, lea.ts (LEA domain types; LEA-frontend keeps a copy)
└── index.ts, server.ts
scripts/lea/       seedMailbox.ts + testMails.ts (test mailbox only), driveSignIn.ts
tests/             lea.*.test.ts, setupEnv.ts
bank.config.json   leaDesk.visibleToRoles
```

## How a mail flows

1. The reader takes each mail in `LEA_IMAP_FOLDER` and saves it with a `MAIL_RECEIVED` audit row.
2. The classifier answers reply needed yes/no, plus a reason type when no (`SCREENED`). If it can't answer, the mail stays "Not checked" (`SCREEN_FAILED`) and is retried every `LEA_SCREEN_RETRY_MS` for `LEA_SCREEN_RETRY_HOURS`. It fails open, so an outage never hides a real request.
3. Files are stored: position 0 is `original.eml`, then the attachments, under `LEA/incoming/<yyyy-mm-dd IST>/<mail id>/<file id>.<ext>`. The files of a mail marked "no" are listed as SKIPPED.
4. The mail moves to `LEA_IMAP_PROCESSED_LABEL` only when no file FAILED.

Opening a mail or downloading a file adds a `MAIL_VIEWED` / `FILE_OPENED` row naming the user and IP.

## Threads

A follow-up lists the Message-IDs it answers in `references` (the References header, plus In-Reply-To when missing from it). The first one is the thread's root: a thread is the mail whose `messageId` is the root and every mail whose `references` contain it (`threadRoot`, `threadOf`, `earlierInThread` in leaMail.service). The list gives each mail `threadSize` and `followUp`; an opened mail lists the other thread mails without their bodies (opening one is its own recorded MAIL_VIEWED).

## How a reply is prepared

1. Staff click "Prepare reply" (POST /mails/:id/reply). Refused for mails screened "no reply", for a SENT reply, while another preparation of the same mail runs, and when `LEA_BANK_DATABASE_URL` or storage is missing.
2. The drafter (Claude, `LEA_REPLY_MODEL`) gets the mail, the earlier mails of its thread (`<earlier-mail>`, so a reminder is answered with the original notice's accounts and periods), all their attachments and the bank schema read from the database catalog (table/column comments, checks, keys). It calls `run_query`; each query runs read-only and is recorded as `QUERY_RUN` (MODEL) with SQL and row count. The model is told only ok/row count/columns, never rows.
3. It calls `submit_reply` with the files (successful queries with rows) and the letter. Files with 0 rows or unknown query ids are sent back to it.
4. One Excel file per chosen query is built and stored under `LEA/outgoing/<date>/<mail id>/<file id>.xlsx` (`FILE_SAVED`, SYSTEM "reply builder").
5. The draft is created or replaced in one transaction with `DRAFT_CREATED` / `DRAFT_REGENERATED` (USER: who asked, IP; after: letter, their reference, model, queries; before: the old draft). The desk's query list comes from that audit row.

## Rules

- `lea_audit_events` is add-only (database trigger). Write through `appendLeaEvent` / `recordLeaEvent` only: they take advisory lock 7242001, keep `occurredAt` increasing, and chain `prevHash`. The hash must never cover `userId`, `incomingFileId` or `outgoingFileId`, which the foreign keys can set to NULL.
- One mailbox, one reader: never run two backends with `LEA_INBOX_ENABLED=true` on the same mailbox.
- Test mails go only to test@eyoris.com (`scripts/lea/seedMailbox.ts` enforces it).
- Never print or commit `.env` (IMAP app password, Anthropic key, JWT secret).
- Mail text is sent to the Anthropic API by the Claude classifier and the reply drafter (with attachments); that needs the bank's sign-off before production. Bank data never goes to the model: keep run_query's answer to ok / row count / columns.
- Model-written SQL runs only through `bankData.runBankQuery` (read-only login, READ ONLY transaction, extended protocol, 15 s timeout, row cap). Never give the drafter another connection.
- The reply letter must not claim an action (freeze, hold, release) was done; the drafter prompt says so.
- After a schema change in LEA-database, copy `prisma/schema.prisma` here and run `npx prisma generate`.
- Routes call services; services call Prisma. Wrap handlers in `asyncHandler`; respond with `success()` / `failure()`.

## Commands

```bash
npm install
npx prisma generate
npm run dev          # tsx, port 3011
npm run build        # tsc → dist/
npm test             # 89 Jest tests, no database, mailbox or API needed
```
