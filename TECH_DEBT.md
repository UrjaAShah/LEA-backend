# Tech debt

Known gaps, carried over when the LEA desk was split out of Eyoris (2026-12-22).

- **Replies can be drafted, not edited or sent.** "Prepare reply" builds the draft (queries, Excel files, letter). Editing the letter (`DRAFT_EDITED`) and sending it (`REPLY_SENT` / `REPLY_SEND_FAILED`, SMTP from the LEA mailbox) are not built.
- **A failed preparation leaves no audit row of its own.** Its `QUERY_RUN` rows are kept, but there is no event type for "preparing the reply failed"; adding one needs a migration (`LeaAuditEventType`).
- **Preparing a reply is one long request** (often 15-60 s). Fine for the desk, but a background job with progress would survive a closed browser tab and a proxy timeout.
- **Row cap is checked after the rows arrive.** `LEA_REPLY_MAX_ROWS` refuses big results, but they are fetched first (the statement timeout bounds it). A cursor would stop early.
- **Replies read the mock bank.** `LEA_BANK_DATABASE_URL` points at `lea_mock_bank`; the real core banking system (or a read-only replica with the same tables or views) has to be connected before production, and the drafter's schema description comes from that database's comments.
- **Claude needs the bank's sign-off.** The classifier sends mail text, and the reply drafter sends mail text and attachments, to the Anthropic API (never bank data). Before production: approval, or switch both to the bank's own model.
- **Google Drive storage is untested against real Google.** `googleDriveStore.ts` is covered by tests with a fake HTTP client only; no OAuth client has been set up yet.
- **No tests for login.** `auth.service.ts` / `auth.routes.ts` came from Eyoris without tests; they were checked live only (login, wrong password, refresh, logout).
- **No audit trail for sign-ins.** Logins and logouts are not recorded anywhere; only actions on mails are.
- **Files of a "Not checked" mail that later turns "no" are kept**, not deleted. Decide whether they should be removed.
