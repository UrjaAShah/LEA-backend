// Log redaction: the staff JWT (Authorization header) and cookies are bearer credentials and must
// NEVER reach logs / SIEM / backups. pino `redact` paths scrubbed from every log record; Node
// lowercases incoming header names, so these match req.headers as pino-http serializes them.
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];
