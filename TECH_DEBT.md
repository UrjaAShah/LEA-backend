# Tech debt

Known gaps, carried over when the LEA desk was split out of Eyoris (2026-12-22).

- **Replies are not built.** `lea_outgoing_mails` / `lea_outgoing_mail_files` and the reply audit events exist in the schema, but there is no draft, edit or send code yet.
- **Claude classifier needs the bank's sign-off.** Mail text (sender, subject, body) is sent to the Anthropic API. Before production: approval, or switch `LEA_CLASSIFIER` to the bank's own model.
- **Google Drive storage is untested against real Google.** `googleDriveStore.ts` is covered by tests with a fake HTTP client only; no OAuth client has been set up yet.
- **No tests for login.** `auth.service.ts` / `auth.routes.ts` came from Eyoris without tests; they were checked live only (login, wrong password, refresh, logout).
- **No audit trail for sign-ins.** Logins and logouts are not recorded anywhere; only actions on mails are.
- **Files of a "Not checked" mail that later turns "no" are kept**, not deleted. Decide whether they should be removed.
