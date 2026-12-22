import { ImapFlow } from 'imapflow';
import { env } from '../../config/env';
import logger from '../../config/logger';
import type { LeaInboxStatus } from '../../types/lea';
import { getLeaMailClassifier } from './classifier';
import { currentFileStore, storageStatus } from './fileStore';
import { intakeMail, screenPending } from './leaMail.service';
import { parseLeaMail } from './mailParser';

// The LEA mailbox reader (IMAP). Keeps one connection with the folder open, so the server announces
// new mail (IDLE; Gmail can take close to a minute), and scans on a timer as well. Each mail is
// saved in lea_incoming_mails, screened, and its files stored (see intakeMail); only then is it
// moved to the processed label. "Not checked" mails are screened again on their own timer.
// Off unless LEA_INBOX_ENABLED=true.

/** The part of ImapFlow a scan uses (tests pass a fake) */
export type InboxClient = Pick<ImapFlow, 'getMailboxLock' | 'search' | 'fetchOne' | 'messageMove'>;

// Bounds one scan, so a mailbox full of old mail is worked through over several scans
export const MAX_MAILS_PER_SCAN = 50;

const settings = () => ({
  enabled: env.LEA_INBOX_ENABLED === 'true',
  host: env.LEA_IMAP_HOST,
  port: parseInt(env.LEA_IMAP_PORT, 10) || 993,
  user: env.LEA_IMAP_USER.trim(),
  pass: env.LEA_IMAP_PASS.replace(/\s+/g, ''),
  folder: env.LEA_IMAP_FOLDER,
  label: env.LEA_IMAP_PROCESSED_LABEL,
  scanMs: Math.max(10_000, parseInt(env.LEA_INBOX_SCAN_MS, 10) || 60_000),
  retryMs: Math.max(60_000, parseInt(env.LEA_SCREEN_RETRY_MS, 10) || 15 * 60_000),
});

const describe = (err: unknown): string => {
  const e = err as { authenticationFailed?: boolean; responseText?: string; message?: string };
  if (e?.authenticationFailed) return 'The mailbox refused the sign-in: check LEA_IMAP_USER and LEA_IMAP_PASS';
  return e?.responseText || e?.message || String(err);
};

/** Runs fn with the folder locked; the lock is held only for the IMAP command itself */
async function locked<T>(client: InboxClient, folder: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(folder);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Takes the mail in the folder: saves, screens and stores each one (see intakeMail), then moves it
 * to the label. A mail is moved only once it is saved and its files are stored, so a failure leaves
 * it in the folder for the next scan. The folder is not locked while a mail is screened or its
 * files stored, which can take seconds. Returns the ids of the newly saved mails.
 */
export async function takeNewMail(client: InboxClient, folder: string, label: string): Promise<string[]> {
  const taken: string[] = [];
  const uids = (await locked(client, folder, () => client.search({ all: true }, { uid: true }))) || [];
  for (const uid of uids.slice(0, MAX_MAILS_PER_SCAN)) {
    try {
      const msg = await locked(client, folder, () => client.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true }));
      if (!msg || !msg.source) continue;
      const mail = await parseLeaMail(msg.source, msg.internalDate ? new Date(msg.internalDate) : undefined);
      const result = await intakeMail(mail, msg.source);
      if (result.isNew) taken.push(result.id);
      if (result.complete) await locked(client, folder, () => client.messageMove(String(uid), label, { uid: true }));
    } catch (err) {
      logger.warn({ uid, reason: describe(err) }, '[lea-inbox] could not take a mail; it stays in the folder for the next scan');
    }
  }
  return taken;
}

let client: ImapFlow | null = null;
let connected = false;
let stopped = true;
let lastCheckedAt: Date | null = null;
let problem: string | null = null;
let scanTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 30_000;
let scanning: Promise<number> | null = null;
let rescan = false;

export function inboxStatus(): LeaInboxStatus {
  const s = settings();
  return {
    enabled: s.enabled,
    configured: Boolean(s.user && s.pass),
    connected,
    address: s.user || null,
    folder: s.folder,
    processedLabel: s.label,
    lastCheckedAt: lastCheckedAt?.toISOString() ?? null,
    problem,
  };
}

/** Takes new mail now; resolves to the number of mails taken */
export async function checkInbox(): Promise<number> {
  const c = client;
  if (!c || !connected) throw new Error(problem ?? 'The LEA mailbox is not connected');
  if (scanning) {
    rescan = true;
    return scanning;
  }
  scanning = (async () => {
    const s = settings();
    let total = 0;
    do {
      rescan = false;
      const ids = await takeNewMail(c, s.folder, s.label);
      lastCheckedAt = new Date();
      total += ids.length;
      if (ids.length) logger.info({ count: ids.length }, '[lea-inbox] new mail taken');
    } while (rescan && client === c);
    return total;
  })().finally(() => {
    scanning = null;
  });
  return scanning;
}

const checkQuietly = () =>
  void checkInbox().catch((err) => {
    if (connected) logger.warn({ reason: describe(err) }, '[lea-inbox] check failed');
  });

function scheduleReconnect(): void {
  if (stopped || reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15 * 60_000);
  logger.info({ inMs: delay }, '[lea-inbox] reconnecting later');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
}

async function connect(): Promise<void> {
  const s = settings();
  const c = new ImapFlow({ host: s.host, port: s.port, secure: true, auth: { user: s.user, pass: s.pass }, logger: false });
  c.on('error', (err) => {
    problem = describe(err);
    logger.warn({ reason: problem }, '[lea-inbox] connection error');
  });
  c.on('close', () => {
    if (client === c) {
      client = null;
      connected = false;
    }
    scheduleReconnect();
  });
  // The open folder announces new mail
  c.on('exists', checkQuietly);
  try {
    await c.connect();
    const folders = await c.list();
    if (!folders.some((f) => f.path === s.label)) await c.mailboxCreate(s.label);
    await c.mailboxOpen(s.folder);
    client = c;
    connected = true;
    problem = null;
    reconnectDelayMs = 30_000;
    logger.info({ address: s.user, folder: s.folder, label: s.label }, '[lea-inbox] connected');
    checkQuietly();
  } catch (err) {
    problem = describe(err);
    logger.warn({ reason: problem }, '[lea-inbox] could not connect');
    c.close();
  }
}

export function startLeaInbox(): void {
  const s = settings();
  if (!s.enabled) {
    logger.info('[lea-inbox] reader disabled (LEA_INBOX_ENABLED=false)');
    return;
  }
  if (!s.user || !s.pass) {
    problem = 'LEA_IMAP_USER and LEA_IMAP_PASS are not set';
    logger.warn(`[lea-inbox] ${problem}; the reader is not started`);
    return;
  }
  if (!stopped) return;
  // An unknown LEA_CLASSIFIER stops startup here rather than at the first mail
  const storage = storageStatus();
  logger.info({ classifier: getLeaMailClassifier().name, storage: storage.provider }, '[lea-inbox] starting');
  if (!storage.ready) logger.warn(`[lea-inbox] ${storage.problem}: mails are saved and screened, but stay in the inbox until their files can be stored`);
  else {
    void currentFileStore().prepare()
      .then((folders) => logger.info({ folders }, '[lea-inbox] file folders ready'))
      .catch((err) => logger.warn({ reason: describe(err) }, '[lea-inbox] could not create the file folders; storing will be retried with each mail'));
  }
  stopped = false;
  void connect();
  scanTimer = setInterval(checkQuietly, s.scanMs);
  if (typeof scanTimer.unref === 'function') scanTimer.unref();
  // "Not checked" mails: screened again on their own, slower timer (each try is a paid model call)
  retryTimer = setInterval(() => {
    void screenPending().catch((err) => logger.warn({ reason: describe(err) }, '[lea-inbox] screening retry failed'));
  }, s.retryMs);
  if (typeof retryTimer.unref === 'function') retryTimer.unref();
}

export async function stopLeaInbox(): Promise<void> {
  stopped = true;
  if (scanTimer) clearInterval(scanTimer);
  if (retryTimer) clearInterval(retryTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  scanTimer = null;
  retryTimer = null;
  reconnectTimer = null;
  const c = client;
  client = null;
  connected = false;
  if (c) await c.logout().catch(() => c.close());
}
