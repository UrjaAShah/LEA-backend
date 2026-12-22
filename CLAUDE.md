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
│       └── leaAudit.service.ts    hash-chained audit rows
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

## Rules

- `lea_audit_events` is add-only (database trigger). Write through `appendLeaEvent` / `recordLeaEvent` only: they take advisory lock 7242001, keep `occurredAt` increasing, and chain `prevHash`. The hash must never cover `userId`, `incomingFileId` or `outgoingFileId`, which the foreign keys can set to NULL.
- One mailbox, one reader: never run two backends with `LEA_INBOX_ENABLED=true` on the same mailbox.
- Test mails go only to test@eyoris.com (`scripts/lea/seedMailbox.ts` enforces it).
- Never print or commit `.env` (IMAP app password, Anthropic key, JWT secret).
- Mail text is sent to the Anthropic API by the Claude classifier; that needs the bank's sign-off before production.
- After a schema change in LEA-database, copy `prisma/schema.prisma` here and run `npx prisma generate`.
- Routes call services; services call Prisma. Wrap handlers in `asyncHandler`; respond with `success()` / `failure()`.

## Commands

```bash
npm install
npx prisma generate
npm run dev          # tsx, port 3011
npm run build        # tsc → dist/
npm test             # 66 Jest tests, no database or mailbox needed
```
