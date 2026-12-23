import crypto from 'crypto';
import path from 'path';
import type { Readable } from 'stream';
import { Prisma, type LeaIncomingMail, type LeaIncomingMailFile } from '@prisma/client';
import { db } from '../../config/database';
import { env } from '../../config/env';
import logger from '../../config/logger';
import type { LeaMail, LeaMailFile, LeaMailSummary, LeaThreadMail } from '../../types/lea';
import { getLeaMailClassifier, type LeaMailClassifier, type LeaMailVerdict } from './classifier';
import { currentFileStore, getFileStore, type StoredFile } from './fileStore';
import { INCOMING_FOLDER } from './storageLayout';
import { appendLeaEvent, MAIL_READER, recordLeaEvent, type LeaAuditInput } from './leaAudit.service';
import type { ParsedLeaMail } from './mailParser';

// LEA desk mails: saving what the reader takes from the mailbox, screening it with the classifier,
// storing its files, and what the desk sees. Every step is recorded in lea_audit_events.
//
// Intake of one mail: save the row, screen it, then store its files (position 0 is the whole mail
// as original.eml, then each attachment). A mail marked "no reply" has its files listed as SKIPPED,
// not stored. A mail the screen could not answer ("Not checked") has them stored, to be safe.
// The reader moves a mail out of the inbox only when none of its files FAILED, so a storage
// failure is retried on the next scan with the mail still at hand.

const LIST_LIMIT = 200;
const TX = { timeout: 15_000 };
// The retry sweep leaves mails this fresh to the intake that is screening them
const RETRY_MIN_AGE_MS = 2 * 60_000;

export interface IntakeResult {
  id: string;
  /** false when the mail was saved by an earlier scan */
  isNew: boolean;
  /** true when no file is waiting to be stored: the mail may leave the inbox */
  complete: boolean;
}

/** The staff member behind a desk action */
export interface Viewer {
  userId: string;
  name: string;
  ip: string | null;
}

interface FileSpec {
  position: number;
  name: string;
  contentType: string;
  content: Buffer;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 1000);

const notFound = (what: string, code: string) => Object.assign(new Error(what), { status: 404, code });

const filesOf = (mail: ParsedLeaMail, source: Buffer): FileSpec[] => [
  { position: 0, name: 'original.eml', contentType: 'message/rfc822', content: source },
  ...mail.attachments.map((a, i) => ({ position: i + 1, name: a.name, contentType: a.contentType, content: a.content })),
];

/** The date (India time) the mail arrived, e.g. 2026-12-22: its storage folder under incoming/ */
export function dayFolder(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Name in storage: the row id plus a plain extension taken from the sender's file name */
export function storageName(id: string, fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? `${id}${ext}` : id;
}

/** A header value from the stored headers ([{ name, value }]), by name, case ignored */
function headerValue(headers: Prisma.JsonValue, name: string): string | null {
  if (!Array.isArray(headers)) return null;
  for (const h of headers) {
    if (h && typeof h === 'object' && !Array.isArray(h) && String(h.name).toLowerCase() === name) return String(h.value ?? '') || null;
  }
  return null;
}

// ── Intake ──────────────────────────────────────────────────────────────────

/** Saves a mail from the mailbox (once per Message-ID), screens it, and stores its files */
export async function intakeMail(mail: ParsedLeaMail, source: Buffer): Promise<IntakeResult> {
  let row = await db.leaIncomingMail.findUnique({ where: { messageId: mail.messageId } });
  let isNew = false;
  if (!row) {
    try {
      row = await db.$transaction(async (tx) => {
        const created = await tx.leaIncomingMail.create({
          data: {
            messageId: mail.messageId,
            references: mail.references,
            fromName: mail.fromName,
            fromEmail: mail.fromEmail,
            to: mail.to,
            cc: mail.cc,
            subject: mail.subject,
            body: mail.body,
            bodyHtml: mail.bodyHtml,
            headers: mail.headers as unknown as Prisma.InputJsonValue,
            receivedAt: mail.receivedAt,
          },
        });
        await appendLeaEvent(tx, {
          event: 'MAIL_RECEIVED',
          actorType: 'SYSTEM',
          actorName: MAIL_READER,
          incomingMailId: created.id,
          after: { messageId: mail.messageId, fromEmail: mail.fromEmail, subject: mail.subject, attachments: mail.attachments.map((a) => a.name) },
        });
        return created;
      }, TX);
      isNew = true;
    } catch (err) {
      // Saved a moment ago by a parallel intake
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      row = await db.leaIncomingMail.findUniqueOrThrow({ where: { messageId: mail.messageId } });
    }
    if (isNew) {
      const replyNeeded = await screenMail(row.id, { replyTo: mail.replyTo, attachmentNames: mail.attachments.map((a) => a.name) });
      row = { ...row, replyNeeded };
    }
  }
  const complete = await storeFiles(row, filesOf(mail, source));
  return { id: row.id, isNew, complete };
}

/** Stores the files not stored yet; true when none is left FAILED */
async function storeFiles(mail: LeaIncomingMail, specs: FileSpec[]): Promise<boolean> {
  const existing = await db.leaIncomingMailFile.findMany({ where: { incomingMailId: mail.id } });
  const byPosition = new Map(existing.map((f) => [f.position, f]));
  let complete = true;
  for (const spec of specs) {
    const have = byPosition.get(spec.position);
    if (have && have.storageStatus !== 'FAILED') continue;
    if (mail.replyNeeded === false) {
      const data = { storageStatus: 'SKIPPED' as const, storageError: null };
      if (have) await db.leaIncomingMailFile.update({ where: { id: have.id }, data });
      else await db.leaIncomingMailFile.create({ data: { ...fileMeta(mail.id, spec), ...data } });
      continue;
    }
    if (!(await storeOne(mail, spec, have))) complete = false;
  }
  return complete;
}

const fileMeta = (incomingMailId: string, spec: FileSpec) => ({
  incomingMailId,
  position: spec.position,
  fileName: spec.name,
  contentType: spec.contentType,
  sizeBytes: spec.content.length,
});

async function storeOne(mail: LeaIncomingMail, spec: FileSpec, have?: LeaIncomingMailFile): Promise<boolean> {
  const id = have?.id ?? crypto.randomUUID();
  const store = currentFileStore();
  let stored: StoredFile;
  try {
    stored = await store.save({
      folders: [INCOMING_FOLDER, dayFolder(mail.receivedAt), mail.id],
      name: storageName(id, spec.name),
      contentType: spec.contentType,
      content: spec.content,
    });
  } catch (err) {
    const reason = message(err);
    logger.warn({ mailId: mail.id, file: spec.name, reason }, '[lea] could not store a file; the mail stays in the inbox and is tried again');
    // One audit step per distinct failure, not one per scan
    if (have?.storageError === reason) return false;
    await db.$transaction(async (tx) => {
      if (have) await tx.leaIncomingMailFile.update({ where: { id }, data: { storageError: reason } });
      else await tx.leaIncomingMailFile.create({ data: { id, ...fileMeta(mail.id, spec), storageStatus: 'FAILED', storageError: reason } });
      await appendLeaEvent(tx, {
        event: 'FILE_SAVE_FAILED',
        actorType: 'SYSTEM',
        actorName: MAIL_READER,
        incomingMailId: mail.id,
        incomingFileId: id,
        after: { fileName: spec.name, provider: store.provider, error: reason },
      });
    }, TX);
    return false;
  }
  const data = {
    storageStatus: 'SAVED' as const,
    storageProvider: stored.provider,
    storagePath: stored.path,
    storageFileId: stored.fileId,
    storageUrl: stored.url,
    storageError: null,
    savedAt: new Date(),
  };
  await db.$transaction(async (tx) => {
    if (have) await tx.leaIncomingMailFile.update({ where: { id }, data });
    else await tx.leaIncomingMailFile.create({ data: { id, ...fileMeta(mail.id, spec), ...data } });
    await appendLeaEvent(tx, {
      event: 'FILE_SAVED',
      actorType: 'SYSTEM',
      actorName: MAIL_READER,
      incomingMailId: mail.id,
      incomingFileId: id,
      after: { fileName: spec.name, provider: stored.provider, path: stored.path, fileId: stored.fileId },
    });
  }, TX);
  return true;
}

// ── Screening ───────────────────────────────────────────────────────────────

const inFlight = new Set<string>();

/**
 * Asks the classifier about a mail that has no answer yet. Returns the answer, or null when it
 * could not answer (the mail stays "Not checked" and the retry sweep tries again).
 * hints: what the intake already knows (the files are stored after screening).
 */
export async function screenMail(id: string, hints?: { replyTo: string | null; attachmentNames: string[] }): Promise<boolean | null> {
  if (inFlight.has(id)) return null;
  inFlight.add(id);
  try {
    const row = await db.leaIncomingMail.findUnique({ where: { id } });
    if (!row) return null;
    if (row.replyNeeded !== null) return row.replyNeeded;
    const attachmentNames = hints?.attachmentNames
      ?? (await db.leaIncomingMailFile.findMany({
        where: { incomingMailId: id, position: { gt: 0 } },
        orderBy: { position: 'asc' },
        select: { fileName: true },
      })).map((f) => f.fileName);

    let classifier: LeaMailClassifier | null = null;
    let verdict: LeaMailVerdict;
    try {
      classifier = getLeaMailClassifier();
      verdict = await classifier.classify({
        fromName: row.fromName,
        fromEmail: row.fromEmail,
        replyTo: hints ? hints.replyTo : headerValue(row.headers, 'reply-to'),
        to: row.to,
        cc: row.cc,
        subject: row.subject,
        body: row.body,
        attachmentNames,
        receivedAt: row.receivedAt,
      });
    } catch (err) {
      const reason = message(err);
      await recordLeaEvent({
        event: 'SCREEN_FAILED',
        actorType: 'MODEL',
        actorName: classifier?.name ?? env.LEA_CLASSIFIER,
        incomingMailId: id,
        after: { error: reason },
      });
      logger.warn({ id, reason }, '[lea] classifier could not answer; the mail is shown as Not checked');
      return null;
    }

    const noReplyReason = verdict.replyNeeded ? null : verdict.noReplyReason ?? 'OTHER';
    await db.$transaction(async (tx) => {
      await tx.leaIncomingMail.update({
        where: { id },
        data: { replyNeeded: verdict.replyNeeded, noReplyReason, classifierReason: verdict.reason ?? null },
      });
      await appendLeaEvent(tx, {
        event: 'SCREENED',
        actorType: 'MODEL',
        actorName: verdict.by ?? classifier?.name ?? env.LEA_CLASSIFIER,
        incomingMailId: id,
        after: { replyNeeded: verdict.replyNeeded, noReplyReason, reason: verdict.reason ?? null },
      });
    }, TX);
    logger.info({ id, replyNeeded: verdict.replyNeeded, noReplyReason }, '[lea] mail screened');
    return verdict.replyNeeded;
  } finally {
    inFlight.delete(id);
  }
}

/** Retries "Not checked" mails that arrived within LEA_SCREEN_RETRY_HOURS */
export async function screenPending(): Promise<number> {
  const hours = Math.max(1, parseInt(env.LEA_SCREEN_RETRY_HOURS, 10) || 24);
  const now = Date.now();
  const pending = await db.leaIncomingMail.findMany({
    where: { replyNeeded: null, createdAt: { gte: new Date(now - hours * 3_600_000), lte: new Date(now - RETRY_MIN_AGE_MS) } },
    select: { id: true },
    orderBy: { receivedAt: 'asc' },
    take: 50,
  });
  for (const { id } of pending) await screenMail(id);
  return pending.length;
}

// ── What the desk sees ──────────────────────────────────────────────────────

const fileDto = (f: LeaIncomingMailFile): LeaMailFile => ({
  id: f.id,
  name: f.fileName,
  contentType: f.contentType,
  size: f.sizeBytes,
  status: f.storageStatus,
});

// ── threads ─────────────────────────────────────────────────────
// A reminder or follow-up lists the Message-IDs it follows up (References, In-Reply-To); the first
// one is the thread's first mail. So a thread is: the mail whose Message-ID is that root, and every
// mail whose references include it.

/** The Message-ID that identifies a mail's thread, or null when the mail has none */
export const threadRoot = (m: { messageId: string | null; references: string[] }): string | null => m.references[0] ?? m.messageId;

const summarySelect = {
  id: true,
  messageId: true,
  references: true,
  fromName: true,
  fromEmail: true,
  subject: true,
  receivedAt: true,
  replyNeeded: true,
  noReplyReason: true,
  reply: { select: { status: true } },
  _count: { select: { files: { where: { position: { gt: 0 } } } } },
} satisfies Prisma.LeaIncomingMailSelect;

type SummaryRow = Prisma.LeaIncomingMailGetPayload<{ select: typeof summarySelect }>;

const threadMailDto = (r: SummaryRow): LeaThreadMail => ({
  id: r.id,
  fromName: r.fromName,
  fromEmail: r.fromEmail,
  subject: r.subject,
  receivedAt: r.receivedAt.toISOString(),
  replyNeeded: r.replyNeeded,
  noReplyReason: r.noReplyReason,
  attachmentCount: r._count.files,
  replyStatus: r.reply?.status ?? null,
});

/** The other mails of a mail's thread, oldest first */
async function threadOf(mail: { id: string; messageId: string | null; references: string[] }): Promise<SummaryRow[]> {
  const root = threadRoot(mail);
  if (!root) return [];
  return db.leaIncomingMail.findMany({
    where: { id: { not: mail.id }, OR: [{ messageId: root }, { references: { has: root } }] },
    orderBy: { receivedAt: 'asc' },
    select: summarySelect,
  });
}

/** The mails before this one in its thread (the original notice, earlier reminders), with their files: what a reply needs to read */
export async function earlierInThread(mail: { id: string; messageId: string | null; references: string[]; receivedAt: Date }) {
  const root = threadRoot(mail);
  if (!root) return [];
  return db.leaIncomingMail.findMany({
    where: { id: { not: mail.id }, receivedAt: { lte: mail.receivedAt }, OR: [{ messageId: root }, { references: { has: root } }] },
    orderBy: { receivedAt: 'asc' },
    include: { files: true },
  });
}

/** Every mail, newest first, without bodies (opening one is recorded) */
export async function listMails(): Promise<LeaMailSummary[]> {
  const rows = await db.leaIncomingMail.findMany({ orderBy: { receivedAt: 'desc' }, take: LIST_LIMIT, select: summarySelect });
  // Threads among the listed mails: how many mails each has, and which mails follow an earlier one
  const byThread = new Map<string, SummaryRow[]>();
  for (const r of rows) {
    const key = threadRoot(r) ?? `id:${r.id}`;
    byThread.set(key, [...(byThread.get(key) ?? []), r]);
  }
  return rows.map((r) => {
    const thread = byThread.get(threadRoot(r) ?? `id:${r.id}`)!;
    const followUp = thread.some((o) => o.id !== r.id && o.receivedAt < r.receivedAt);
    return { ...threadMailDto(r), threadSize: thread.length, followUp };
  });
}

/** Records a staff step; a token naming a user that is gone (e.g. after a reseed) keeps the name only */
export async function recordUserEvent(viewer: Viewer, input: Omit<LeaAuditInput, 'actorType' | 'actorName' | 'userId' | 'ipAddress'>): Promise<void> {
  const step = { ...input, actorType: 'USER' as const, actorName: viewer.name, ipAddress: viewer.ip };
  try {
    await recordLeaEvent({ ...step, userId: viewer.userId });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003')) throw err;
    await recordLeaEvent({ ...step, userId: null });
  }
}

/** One mail with its body and files; records that the viewer opened it */
/** One mail; the route adds its reply (leaReply.service) */
export async function openMail(id: string, viewer: Viewer): Promise<Omit<LeaMail, 'reply'>> {
  const row = await db.leaIncomingMail.findUnique({ where: { id }, include: { files: { orderBy: { position: 'asc' } }, reply: { select: { status: true } } } });
  if (!row) throw notFound('LEA mail not found', 'LEA_MAIL_NOT_FOUND');
  await recordUserEvent(viewer, { event: 'MAIL_VIEWED', incomingMailId: id });
  const original = row.files.find((f) => f.position === 0);
  const attachments = row.files.filter((f) => f.position > 0);
  const thread = await threadOf(row);
  return {
    id: row.id,
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    subject: row.subject,
    receivedAt: row.receivedAt.toISOString(),
    replyNeeded: row.replyNeeded,
    noReplyReason: row.noReplyReason,
    attachmentCount: attachments.length,
    replyStatus: row.reply?.status ?? null,
    threadSize: thread.length + 1,
    followUp: thread.some((t) => t.receivedAt < row.receivedAt),
    to: row.to,
    cc: row.cc,
    body: row.body,
    classifierReason: row.classifierReason,
    original: original ? fileDto(original) : null,
    attachments: attachments.map(fileDto),
    thread: thread.map(threadMailDto),
  };
}

/** A stored file of a mail, for download; records that the viewer opened it */
export async function openMailFile(mailId: string, fileId: string, viewer: Viewer): Promise<{ stream: Readable; fileName: string; contentType: string }> {
  const file = await db.leaIncomingMailFile.findFirst({ where: { id: fileId, incomingMailId: mailId } });
  if (!file) throw notFound('LEA file not found', 'LEA_FILE_NOT_FOUND');
  if (file.storageStatus !== 'SAVED' || !file.storageProvider || !file.storagePath) {
    throw Object.assign(new Error('This file was not stored'), { status: 409, code: 'LEA_FILE_NOT_STORED' });
  }
  const stream = await getFileStore(file.storageProvider).open({ storagePath: file.storagePath, storageFileId: file.storageFileId });
  try {
    await recordUserEvent(viewer, { event: 'FILE_OPENED', incomingMailId: mailId, incomingFileId: file.id, after: { fileName: file.fileName } });
  } catch (err) {
    stream.destroy();
    throw err;
  }
  return { stream, fileName: file.fileName, contentType: file.contentType };
}
