import 'dotenv/config';
import { z } from 'zod';
import type { StringValue } from 'ms';

// A duration string for jsonwebtoken/ms. Unit is mandatory — a bare number
// like "3600" would be parsed by ms as 3.6 seconds (not 3600 seconds), which
// is a known footgun. Only short-form units that ms@2.0 actually supports;
// "w"/weeks is not in ms@2.0 so we don't accept it.
const durationRegex = /^\d+\s?(ms|s|m|h|d|y)$/i;
const duration = (defaultValue: StringValue) =>
  z.string().regex(durationRegex, 'must be a duration with unit (ms|s|m|h|d|y), e.g. "24h", "7d", "30s"').default(defaultValue).transform((v) => v as StringValue);


const envSchema = z.object({
  PORT: z.string().default('3011'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: duration('24h'),
  JWT_REFRESH_EXPIRES_IN: duration('7d'),
  CORS_ORIGIN: z.string().default('http://localhost:8081'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  // LEA desk mailbox reader (IMAP). Default OFF: when on, every mail in LEA_IMAP_FOLDER is saved
  // into lea_incoming_mails, screened by the classifier, its files stored (LEA_FILE_STORAGE), and
  // then moved to LEA_IMAP_PROCESSED_LABEL. Use a mailbox dedicated to LEA requests.
  // Gmail / Google Workspace: LEA_IMAP_PASS is an app password.
  LEA_INBOX_ENABLED: z.enum(['true', 'false']).default('false'),
  LEA_IMAP_HOST: z.string().default('imap.gmail.com'),
  LEA_IMAP_PORT: z.string().default('993'),
  LEA_IMAP_USER: z.string().default(''),
  LEA_IMAP_PASS: z.string().default(''),
  LEA_IMAP_FOLDER: z.string().default('INBOX'),
  LEA_IMAP_PROCESSED_LABEL: z.string().default('LEA desk'),
  // Scan cadence. The open folder also announces new mail (IMAP IDLE), but Gmail can take close
  // to a minute to do so, so new mail reaches the desk within about this long.
  LEA_INBOX_SCAN_MS: z.string().default(String(60 * 1000)),
  // Which classifier screens incoming mail (see src/services/lea/classifier.ts): claude | none
  LEA_CLASSIFIER: z.string().default('claude'),
  LEA_CLASSIFIER_MODEL: z.string().default('claude-opus-5-5'),
  // A mail the classifier could not answer stays "Not checked" and is retried every
  // LEA_SCREEN_RETRY_MS, for LEA_SCREEN_RETRY_HOURS after it arrived
  LEA_SCREEN_RETRY_MS: z.string().default(String(15 * 60 * 1000)),
  LEA_SCREEN_RETRY_HOURS: z.string().default('24'),
  // Where the files of LEA mails go (the whole mail as original.eml, and each attachment):
  //   folder: under LEA_FILES_DIR (an absolute path; the bank's file share in production)
  //   gdrive: Google Drive of the LEA mailbox account. Run `npm run lea:drive-signin` once to
  //           fill LEA_GDRIVE_REFRESH_TOKEN; it needs an OAuth client (LEA_GDRIVE_CLIENT_ID/SECRET).
  // A mail leaves the inbox only once its files are stored, so a storage failure is retried.
  LEA_FILE_STORAGE: z.enum(['folder', 'gdrive']).default('folder'),
  LEA_FILES_DIR: z.string().default(''),
  LEA_GDRIVE_CLIENT_ID: z.string().default(''),
  LEA_GDRIVE_CLIENT_SECRET: z.string().default(''),
  LEA_GDRIVE_REFRESH_TOKEN: z.string().default(''),
  // Top folder in "My Drive" for LEA files
  LEA_GDRIVE_FOLDER: z.string().default('LEA'),

  // Draft replies ("Prepare reply" on the desk). The model reads the mail and its attachments and
  // writes SQL; the queries run against the bank's data through LEA_BANK_DATABASE_URL, a login
  // that can only read (lea_bank_reader on the mock bank, see LEA-database/mock-bank). The model
  // gets back row counts only; the rows go straight into one Excel file per item, stored under
  // LEA/outgoing/<date>/<mail id>/.
  LEA_BANK_DATABASE_URL: z.string().default(''),
  LEA_BANK_NAME: z.string().default('Eyoris Bank'),
  LEA_REPLY_MODEL: z.string().default('claude-opus-5-5'),
  // Address the reply is sent from (empty: the LEA mailbox, LEA_IMAP_USER)
  LEA_REPLY_FROM: z.string().default(''),
  // A query returning more rows than this is refused (ask for a narrower period)
  LEA_REPLY_MAX_ROWS: z.string().default('100000'),
  // Most queries the model may run for one reply
  LEA_REPLY_MAX_QUERIES: z.string().default('25'),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error('[Config] Invalid environment variables:');
  result.error.errors.forEach((err) => {
    console.error(`  ${err.path.join('.')}: ${err.message}`);
  });
  process.exit(1);
}

export const env = result.data;
