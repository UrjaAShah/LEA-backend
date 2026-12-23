import crypto from 'crypto';
import type { Readable } from 'stream';
import { Prisma, type LeaOutgoingMailFile } from '@prisma/client';
import { db } from '../../config/database';
import { env } from '../../config/env';
import logger from '../../config/logger';
import type { LeaMailFile, LeaReply, LeaReplyQuery, LeaReplyReadiness } from '../../types/lea';
import { appendLeaEvent, recordLeaEvent } from './leaAudit.service';
import { bankDataProblem, bankSchemaText, runBankQuery, type BankResult } from './bankData';
import { currentFileStore, getFileStore, OUTGOING_FOLDER, storageStatus } from './fileStore';
import { dayFolder, earlierInThread, recordUserEvent, type Viewer } from './leaMail.service';
import { attachmentsForModel } from './mailAttachments';
import { buildReplyWorkbook, replyFileName } from './replyExcel';
import { getReplyDrafter, type LeaReplyDrafter, type QueryOutcome } from './replyDrafter';

// "Prepare reply": the model reads the mail and writes queries (replyDrafter), the queries run
// read-only on the bank's data (bankData), each one recorded as QUERY_RUN; the rows go into one
// Excel file per item (replyExcel), stored under LEA/outgoing/<date>/<mail id>/ and listed in
// lea_outgoing_mail_files; the draft is lea_outgoing_mails (one per mail). Preparing again
// replaces the draft and its file rows; the old draft stays in the audit trail (DRAFT_REGENERATED
// "before") and its files stay in storage.

const TX = { timeout: 15_000 };
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const REPLY_BUILDER = 'reply builder';

const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 1000);

let testDrafter: LeaReplyDrafter | null = null;
/** Tests only: use this drafter instead of Claude */
export function setReplyDrafterForTests(d: LeaReplyDrafter | null): void { testDrafter = d; }
const drafter = () => testDrafter ?? getReplyDrafter(env.LEA_REPLY_MODEL);

export function replyReadiness(): LeaReplyReadiness {
  const storage = storageStatus();
  const problem = bankDataProblem() ?? (storage.ready ? null : `Files cannot be stored: ${storage.problem}`);
  return { ready: problem === null, problem, model: drafter().name };
}

const istDate = (d: Date) => dayFolder(d).split('-').reverse().join('-');
const istDateTime = (d: Date) => `${istDate(d)} ${new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(d)} IST`;
const replySubject = (subject: string) => (/^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`);

const outgoingFileDto = (f: LeaOutgoingMailFile): LeaMailFile => ({ id: f.id, name: f.fileName, contentType: f.contentType, size: f.sizeBytes, status: f.storageStatus });

interface DraftAfter { theirReference?: string; model?: string; queries?: LeaReplyQuery[]; earlierMails?: LeaReply['earlierMails'] }

/** The mail's reply with its files and the queries behind it (from the latest draft step in the audit trail) */
export async function replyView(incomingMailId: string): Promise<LeaReply | null> {
  const reply = await db.leaOutgoingMail.findUnique({ where: { incomingMailId }, include: { files: { orderBy: { position: 'asc' } } } });
  if (!reply) return null;
  const step = await db.leaAuditEvent.findFirst({ where: { outgoingMailId: reply.id, event: { in: ['DRAFT_CREATED', 'DRAFT_REGENERATED'] } }, orderBy: { occurredAt: 'desc' } });
  const after = (step?.after ?? {}) as DraftAfter;
  return {
    id: reply.id,
    status: reply.status,
    fromEmail: reply.fromEmail,
    to: reply.to,
    cc: reply.cc,
    subject: reply.subject,
    body: reply.body,
    theirReference: after.theirReference ?? null,
    preparedBy: step?.actorName ?? null,
    preparedAt: step?.occurredAt.toISOString() ?? null,
    model: after.model ?? null,
    files: reply.files.map(outgoingFileDto),
    queries: after.queries ?? [],
    earlierMails: after.earlierMails ?? [],
  };
}

const inFlight = new Set<string>();

export async function prepareReply(incomingMailId: string, viewer: Viewer): Promise<LeaReply> {
  const mail = await db.leaIncomingMail.findUnique({ where: { id: incomingMailId }, include: { files: true, reply: true } });
  if (!mail) throw fail(404, 'LEA_MAIL_NOT_FOUND', 'LEA mail not found');
  if (mail.replyNeeded === false) throw fail(409, 'LEA_REPLY_NOT_NEEDED', 'This mail was screened as needing no reply');
  if (mail.reply?.status === 'SENT') throw fail(409, 'LEA_REPLY_ALREADY_SENT', 'The reply to this mail has already been sent');
  const ready = replyReadiness();
  if (!ready.ready) throw fail(409, 'LEA_REPLY_NOT_CONFIGURED', ready.problem!);
  if (inFlight.has(incomingMailId)) throw fail(409, 'LEA_REPLY_IN_PROGRESS', 'A reply to this mail is already being prepared');
  inFlight.add(incomingMailId);

  try {
    const model = drafter();
    // A reminder is read with the earlier mails of its thread: the original notice holds the request
    const earlier = await earlierInThread(mail);
    const budget = { used: 0 };
    const schema = await bankSchemaText();
    const attachments = await attachmentsForModel(mail.files, { budget });
    for (const e of earlier) {
      const more = await attachmentsForModel(e.files, { budget, source: `From the earlier mail of ${istDate(e.receivedAt)}` });
      attachments.blocks.push(...more.blocks);
      attachments.notes.push(...more.notes);
    }
    const results = new Map<string, BankResult>();
    const queries: LeaReplyQuery[] = [];
    const maxQueries = Number(env.LEA_REPLY_MAX_QUERIES);

    const runQuery = async (purpose: string, sql: string): Promise<QueryOutcome> => {
      const queryId = `Q${queries.length + 1}`;
      let outcome: QueryOutcome;
      if (queries.length >= maxQueries) {
        outcome = { queryId, ok: false, error: `Query limit reached (${maxQueries}); submit the reply with what you have` };
      } else {
        try {
          const r = await runBankQuery(sql);
          results.set(queryId, r);
          outcome = { queryId, ok: true, rowCount: r.rows.length, columns: r.columns.map((c) => c.name) };
        } catch (err) {
          outcome = { queryId, ok: false, error: message(err) };
        }
      }
      queries.push({ id: queryId, purpose, sql, rowCount: outcome.ok ? outcome.rowCount : null, error: outcome.ok ? null : outcome.error, fileName: null });
      // Recorded as it happens: the SQL and the row count, never the rows
      await recordLeaEvent({
        event: 'QUERY_RUN', actorType: 'MODEL', actorName: model.name, incomingMailId, outgoingMailId: mail.reply?.id ?? null,
        after: { queryId, purpose, sql, rowCount: outcome.ok ? outcome.rowCount : null, columns: outcome.ok ? outcome.columns : null, error: outcome.ok ? null : outcome.error, requestedBy: viewer.name },
      });
      return outcome;
    };

    const now = new Date();
    const draft = await model.draft({
      bankName: env.LEA_BANK_NAME,
      today: istDate(now),
      mail: { fromName: mail.fromName, fromEmail: mail.fromEmail, to: mail.to, cc: mail.cc, subject: mail.subject, receivedAt: mail.receivedAt, body: mail.body },
      earlier: earlier.map((e) => ({ fromName: e.fromName, fromEmail: e.fromEmail, to: e.to, subject: e.subject, receivedAt: e.receivedAt, body: e.body })),
      attachmentNotes: attachments.notes,
      attachmentBlocks: attachments.blocks,
      schema,
      runQuery,
    });

    const used = new Set<string>();
    const books: { queryId: string; fileName: string; content: Buffer }[] = [];
    for (const f of draft.files) {
      const r = results.get(f.queryId)!;
      const fileName = replyFileName(f.fileName, used);
      books.push({ queryId: f.queryId, fileName, content: await buildReplyWorkbook({ bankName: env.LEA_BANK_NAME, title: f.title, theirReference: draft.theirReference || mail.subject, preparedAt: istDateTime(now), columns: r.columns, rows: r.rows }) });
      queries.find((q) => q.id === f.queryId)!.fileName = fileName;
    }

    const subject = replySubject(mail.subject);
    const fromEmail = env.LEA_REPLY_FROM || env.LEA_IMAP_USER || 'lea-desk';
    const userId = (await db.user.count({ where: { id: viewer.userId } })) ? viewer.userId : null;
    const outgoing = await db.$transaction(async (tx) => {
      const previous = await tx.leaOutgoingMail.findUnique({ where: { incomingMailId }, include: { files: { orderBy: { position: 'asc' } } } });
      if (previous?.status === 'SENT') throw fail(409, 'LEA_REPLY_ALREADY_SENT', 'The reply to this mail has already been sent');
      const data = { status: 'DRAFT' as const, fromEmail, to: mail.fromEmail, cc: null, subject, body: draft.body, sqlQueries: queries.map((q) => q.sql), messageId: null, sentById: null, sentAt: null };
      let row;
      if (previous) {
        await tx.leaOutgoingMailFile.deleteMany({ where: { outgoingMailId: previous.id } });
        row = await tx.leaOutgoingMail.update({ where: { id: previous.id }, data });
      } else {
        row = await tx.leaOutgoingMail.create({ data: { ...data, incomingMailId } });
      }
      await appendLeaEvent(tx, {
        event: previous ? 'DRAFT_REGENERATED' : 'DRAFT_CREATED', actorType: 'USER', actorName: viewer.name, userId, ipAddress: viewer.ip,
        incomingMailId, outgoingMailId: row.id,
        before: previous ? { subject: previous.subject, body: previous.body, sqlQueries: previous.sqlQueries, files: previous.files.map((f) => ({ fileName: f.fileName, storagePath: f.storagePath })) } : null,
        after: {
          subject, to: mail.fromEmail, body: draft.body, theirReference: draft.theirReference, model: draft.by, queries,
          // the earlier mails of the thread the model read with this one
          earlierMails: earlier.map((e) => ({ id: e.id, subject: e.subject, receivedAt: e.receivedAt.toISOString() })),
        } as unknown as Prisma.InputJsonValue,
      });
      return row;
    }, TX);

    const store = currentFileStore();
    for (const [i, book] of books.entries()) {
      const id = crypto.randomUUID();
      const meta = { id, outgoingMailId: outgoing.id, position: i + 1, fileName: book.fileName, contentType: XLSX_TYPE, sizeBytes: book.content.length };
      try {
        const saved = await store.save({ folders: [OUTGOING_FOLDER, dayFolder(now), incomingMailId], name: `${id}.xlsx`, contentType: XLSX_TYPE, content: book.content });
        await db.$transaction(async (tx) => {
          await tx.leaOutgoingMailFile.create({ data: { ...meta, storageStatus: 'SAVED', storageProvider: saved.provider, storagePath: saved.path, storageFileId: saved.fileId, storageUrl: saved.url, savedAt: new Date() } });
          await appendLeaEvent(tx, { event: 'FILE_SAVED', actorType: 'SYSTEM', actorName: REPLY_BUILDER, incomingMailId, outgoingMailId: outgoing.id, outgoingFileId: id, after: { fileName: book.fileName, storagePath: saved.path, sizeBytes: book.content.length } });
        }, TX);
      } catch (err) {
        logger.error({ incomingMailId, fileName: book.fileName, reason: message(err) }, '[lea-reply] could not store a reply file');
        await db.$transaction(async (tx) => {
          await tx.leaOutgoingMailFile.create({ data: { ...meta, storageStatus: 'FAILED', storageError: message(err) } });
          await appendLeaEvent(tx, { event: 'FILE_SAVE_FAILED', actorType: 'SYSTEM', actorName: REPLY_BUILDER, incomingMailId, outgoingMailId: outgoing.id, outgoingFileId: id, after: { fileName: book.fileName, error: message(err) } });
        }, TX);
      }
    }

    logger.info({ incomingMailId, queries: queries.length, files: books.length, by: draft.by }, '[lea-reply] draft prepared');
    return (await replyView(incomingMailId))!;
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err;
    logger.error({ incomingMailId, reason: message(err) }, '[lea-reply] preparing the reply failed');
    throw fail(502, 'LEA_REPLY_FAILED', `The reply could not be prepared: ${message(err)}`);
  } finally {
    inFlight.delete(incomingMailId);
  }
}

export async function openReplyFile(incomingMailId: string, fileId: string, viewer: Viewer): Promise<{ stream: Readable; fileName: string; contentType: string }> {
  const file = await db.leaOutgoingMailFile.findFirst({ where: { id: fileId, outgoingMail: { incomingMailId } } });
  if (!file) throw fail(404, 'LEA_FILE_NOT_FOUND', 'Reply file not found');
  if (file.storageStatus !== 'SAVED' || !file.storageProvider || !file.storagePath) throw fail(409, 'LEA_FILE_NOT_STORED', 'This file was not stored');
  const stream = await getFileStore(file.storageProvider).open({ storagePath: file.storagePath, storageFileId: file.storageFileId });
  try {
    await recordUserEvent(viewer, { event: 'FILE_OPENED', incomingMailId, outgoingMailId: file.outgoingMailId, outgoingFileId: file.id, after: { fileName: file.fileName } });
  } catch (err) {
    stream.destroy();
    throw err;
  }
  return { stream, fileName: file.fileName, contentType: file.contentType };
}
