// Intake, screening, file storage and what the desk sees, with Prisma, the classifier, the file
// store and the audit trail mocked. Transactions run their callback against the same mock.
jest.mock('../src/config/database', () => {
  const db = {
    leaIncomingMail: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    leaIncomingMailFile: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  };
  return { db };
});
jest.mock('../src/services/lea/classifier', () => ({ getLeaMailClassifier: jest.fn() }));
jest.mock('../src/services/lea/leaAudit.service', () => ({ appendLeaEvent: jest.fn(), recordLeaEvent: jest.fn(), MAIL_READER: 'mail reader' }));
jest.mock('../src/services/lea/fileStore', () => ({ currentFileStore: jest.fn(), getFileStore: jest.fn() }));

import { Readable } from 'stream';
import { Prisma } from '@prisma/client';
import { db } from '../src/config/database';
import { getLeaMailClassifier } from '../src/services/lea/classifier';
import { currentFileStore, getFileStore } from '../src/services/lea/fileStore';
import { appendLeaEvent, recordLeaEvent } from '../src/services/lea/leaAudit.service';
import {
  intakeMail,
  listMails,
  dayFolder,
  openMail,
  openMailFile,
  screenPending,
  storageName,
} from '../src/services/lea/leaMail.service';
import type { ParsedLeaMail } from '../src/services/lea/mailParser';

type Mocks = Record<string, jest.Mock>;
const mock = db as unknown as { leaIncomingMail: Mocks; leaIncomingMailFile: Mocks; $transaction: jest.Mock };
const mails = mock.leaIncomingMail;
const files = mock.leaIncomingMailFile;
const append = appendLeaEvent as jest.Mock;
const record = recordLeaEvent as jest.Mock;
const classify = jest.fn();
const store = { provider: 'FOLDER', save: jest.fn(), open: jest.fn(), problem: () => null };

const SOURCE = Buffer.from('From: insp@police.example\r\nSubject: Notice\r\n\r\nFurnish the statement.\r\n');
const PDF = Buffer.from('%PDF-1.4 notice');

const PARSED: ParsedLeaMail = {
  messageId: '<lea-01@police.example>',
  references: ['<earlier@police.example>'],
  fromName: 'Insp. R. Deshmukh',
  fromEmail: 'insp@police.example',
  replyTo: null,
  to: 'test@eyoris.com',
  cc: 'sho@police.example',
  subject: 'Notice u/s 94 BNSS',
  body: 'Furnish the statement of A/c ACC-2024-00143.',
  bodyHtml: '<p>Furnish the statement of A/c ACC-2024-00143.</p>',
  headers: [{ name: 'Subject', value: 'Notice u/s 94 BNSS' }],
  attachments: [{ name: 'notice.pdf', contentType: 'application/pdf', size: PDF.length, content: PDF }],
  receivedAt: new Date('2026-12-10T05:50:00Z'),
};

const ROW = {
  id: 'mail-1',
  messageId: PARSED.messageId,
  references: PARSED.references,
  fromName: PARSED.fromName,
  fromEmail: PARSED.fromEmail,
  to: PARSED.to,
  cc: PARSED.cc,
  subject: PARSED.subject,
  body: PARSED.body,
  bodyHtml: PARSED.bodyHtml,
  headers: [{ name: 'Reply-To', value: 'other@gmail.example' }],
  receivedAt: PARSED.receivedAt,
  replyNeeded: null as boolean | null,
  noReplyReason: null as string | null,
  classifierReason: null as string | null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const fileRow = (over: object) => ({
  id: 'file-0', incomingMailId: 'mail-1', position: 0, fileName: 'original.eml', contentType: 'message/rfc822',
  sizeBytes: 10, storageStatus: 'SAVED', storageProvider: 'FOLDER', storagePath: '/lea/x.eml', storageFileId: null,
  storageUrl: null, storageError: null, savedAt: new Date(), createdAt: new Date(), ...over,
});

const events = () => append.mock.calls.map((c) => c[1].event);
const VIEWER = { userId: 'user-1', name: 'Sneha Reddy', ip: '10.0.0.5' };

beforeEach(() => {
  jest.resetAllMocks();
  mock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
  (getLeaMailClassifier as jest.Mock).mockReturnValue({ name: 'claude:claude-opus-5-5', classify });
  (currentFileStore as jest.Mock).mockReturnValue(store);
  (getFileStore as jest.Mock).mockReturnValue(store);
  store.save.mockImplementation(async (f: { folders: string[]; name: string }) => ({ provider: 'FOLDER', path: `/lea/LEA/${f.folders.join('/')}/${f.name}`, fileId: null, url: null }));
  mails.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ ...ROW });
  mails.create.mockResolvedValue({ ...ROW });
  mails.update.mockResolvedValue({});
  files.findMany.mockResolvedValue([]);
  files.create.mockResolvedValue({});
  files.update.mockResolvedValue({});
  append.mockResolvedValue('event-id');
  record.mockResolvedValue('event-id');
});

describe('intakeMail', () => {
  it('saves a new mail, screens it, stores original.eml and the attachment, recording each step', async () => {
    classify.mockResolvedValue({ replyNeeded: true, reason: 'Police notice.', by: 'claude:claude-opus-5-5' });

    await expect(intakeMail(PARSED, SOURCE)).resolves.toEqual({ id: 'mail-1', isNew: true, complete: true });

    expect(mails.create.mock.calls[0][0].data).toMatchObject({
      messageId: '<lea-01@police.example>', cc: 'sho@police.example', bodyHtml: PARSED.bodyHtml, headers: PARSED.headers,
    });
    expect(classify).toHaveBeenCalledWith(expect.objectContaining({ replyTo: null, cc: 'sho@police.example', attachmentNames: ['notice.pdf'] }));
    expect(mails.update).toHaveBeenCalledWith({ where: { id: 'mail-1' }, data: { replyNeeded: true, noReplyReason: null, classifierReason: 'Police notice.' } });

    // position 0 = the whole mail, 1 = the attachment; incoming/<date in India>/<mail id>
    expect(store.save.mock.calls.map((c) => [c[0].folders, c[0].contentType, c[0].content])).toEqual([
      [['incoming', '2026-12-10', 'mail-1'], 'message/rfc822', SOURCE],
      [['incoming', '2026-12-10', 'mail-1'], 'application/pdf', PDF],
    ]);
    expect(store.save.mock.calls[0][0].name).toMatch(/^[0-9a-f-]{36}\.eml$/);
    expect(store.save.mock.calls[1][0].name).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    const created = files.create.mock.calls.map((c) => c[0].data);
    expect(created.map((d) => [d.position, d.fileName, d.storageStatus, d.storageProvider])).toEqual([
      [0, 'original.eml', 'SAVED', 'FOLDER'],
      [1, 'notice.pdf', 'SAVED', 'FOLDER'],
    ]);
    // The stored name is the row id
    expect(store.save.mock.calls[1][0].name).toBe(`${created[1].id}.pdf`);

    expect(events()).toEqual(['MAIL_RECEIVED', 'SCREENED', 'FILE_SAVED', 'FILE_SAVED']);
    expect(append.mock.calls[1][1]).toMatchObject({ actorType: 'MODEL', actorName: 'claude:claude-opus-5-5', after: { replyNeeded: true } });
    expect(append.mock.calls[2][1]).toMatchObject({ actorType: 'SYSTEM', actorName: 'mail reader', incomingFileId: created[0].id });
  });

  it('lists the files of a mail marked "no reply" as SKIPPED without storing them', async () => {
    classify.mockResolvedValue({ replyNeeded: false, noReplyReason: 'SPAM', reason: 'Newsletter.' });

    await expect(intakeMail(PARSED, SOURCE)).resolves.toMatchObject({ complete: true });

    expect(mails.update.mock.calls[0][0].data).toEqual({ replyNeeded: false, noReplyReason: 'SPAM', classifierReason: 'Newsletter.' });
    expect(store.save).not.toHaveBeenCalled();
    expect(files.create.mock.calls.map((c) => [c[0].data.position, c[0].data.storageStatus])).toEqual([[0, 'SKIPPED'], [1, 'SKIPPED']]);
    expect(events()).toEqual(['MAIL_RECEIVED', 'SCREENED']);
  });

  it('a "no" without a reason type is stored as OTHER', async () => {
    classify.mockResolvedValue({ replyNeeded: false, reason: '?' });
    await intakeMail(PARSED, SOURCE);
    expect(mails.update.mock.calls[0][0].data.noReplyReason).toBe('OTHER');
  });

  it('when the screen cannot answer: records the failure, leaves the mail Not checked, still stores its files', async () => {
    classify.mockRejectedValue(new Error('Claude rate limit reached (429)'));

    await expect(intakeMail(PARSED, SOURCE)).resolves.toMatchObject({ complete: true });

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ event: 'SCREEN_FAILED', actorType: 'MODEL', after: { error: 'Claude rate limit reached (429)' } }));
    expect(mails.update).not.toHaveBeenCalled();
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it('keeps the mail in the inbox when a file cannot be stored, and records the failure once', async () => {
    classify.mockResolvedValue({ replyNeeded: true, reason: 'Police notice.' });
    store.save.mockRejectedValue(new Error('LEA_FILES_DIR is not set'));

    await expect(intakeMail(PARSED, SOURCE)).resolves.toMatchObject({ isNew: true, complete: false });
    expect(files.create.mock.calls.map((c) => [c[0].data.storageStatus, c[0].data.storageError])).toEqual([
      ['FAILED', 'LEA_FILES_DIR is not set'],
      ['FAILED', 'LEA_FILES_DIR is not set'],
    ]);
    expect(events()).toEqual(['MAIL_RECEIVED', 'SCREENED', 'FILE_SAVE_FAILED', 'FILE_SAVE_FAILED']);

    // Next scan, same reason: no new audit steps
    append.mockClear();
    files.findMany.mockResolvedValue([
      fileRow({ id: 'f0', storageStatus: 'FAILED', storageError: 'LEA_FILES_DIR is not set' }),
      fileRow({ id: 'f1', position: 1, fileName: 'notice.pdf', storageStatus: 'FAILED', storageError: 'LEA_FILES_DIR is not set' }),
    ]);
    mails.findUnique.mockResolvedValue({ ...ROW, replyNeeded: true });
    await expect(intakeMail(PARSED, SOURCE)).resolves.toEqual({ id: 'mail-1', isNew: false, complete: false });
    expect(append).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(1);

    // Storage fixed: the same rows become SAVED
    store.save.mockResolvedValue({ provider: 'FOLDER', path: '/lea/x', fileId: null, url: null });
    await expect(intakeMail(PARSED, SOURCE)).resolves.toMatchObject({ complete: true });
    expect(files.update.mock.calls.map((c) => [c[0].where.id, c[0].data.storageStatus])).toEqual([['f0', 'SAVED'], ['f1', 'SAVED']]);
    expect(events()).toEqual(['FILE_SAVED', 'FILE_SAVED']);
  });

  it('leaves a mail saved and stored before alone (it only needs moving)', async () => {
    mails.findUnique.mockReset().mockResolvedValue({ ...ROW, replyNeeded: true });
    files.findMany.mockResolvedValue([fileRow({}), fileRow({ id: 'f1', position: 1, fileName: 'notice.pdf' })]);

    await expect(intakeMail(PARSED, SOURCE)).resolves.toEqual({ id: 'mail-1', isNew: false, complete: true });
    expect(mails.create).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('takes the row a parallel intake saved a moment ago', async () => {
    mails.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '5.22.0' }));
    mails.findUniqueOrThrow.mockResolvedValue({ ...ROW, replyNeeded: true });
    files.findMany.mockResolvedValue([fileRow({}), fileRow({ id: 'f1', position: 1 })]);

    await expect(intakeMail(PARSED, SOURCE)).resolves.toEqual({ id: 'mail-1', isNew: false, complete: true });
    expect(classify).not.toHaveBeenCalled();
  });
});

it('screenPending retries Not checked mails from the last 24 hours, using the stored headers and files', async () => {
  mails.findMany.mockResolvedValue([{ id: 'mail-1' }]);
  mails.findUnique.mockReset().mockResolvedValue({ ...ROW });
  files.findMany.mockResolvedValue([{ fileName: 'notice.pdf' }]);
  classify.mockResolvedValue({ replyNeeded: false, noReplyReason: 'SUSPECTED_FAKE', reason: 'Reply-To points elsewhere.' });

  await expect(screenPending()).resolves.toBe(1);

  const { where } = mails.findMany.mock.calls[0][0];
  expect(where.replyNeeded).toBeNull();
  const windowMs = where.createdAt.lte.getTime() - where.createdAt.gte.getTime();
  expect(windowMs).toBe(24 * 3_600_000 - 2 * 60_000);
  expect(classify).toHaveBeenCalledWith(expect.objectContaining({ replyTo: 'other@gmail.example', attachmentNames: ['notice.pdf'] }));
  expect(mails.update.mock.calls[0][0].data).toMatchObject({ replyNeeded: false, noReplyReason: 'SUSPECTED_FAKE' });
});

describe('what the desk sees', () => {
  it('lists every mail newest first, without bodies', async () => {
    mails.findMany.mockResolvedValue([
      { id: 'a', messageId: '<a@p>', references: [], fromName: 'x', fromEmail: 'x@p.example', subject: 's', receivedAt: new Date('2026-12-10T05:50:00Z'), replyNeeded: false, noReplyReason: 'SPAM', _count: { files: 2 } },
      { id: 'b', messageId: '<b@police>', references: [], fromName: 'y', fromEmail: 'y@police.example', subject: 't', receivedAt: new Date('2026-12-09T05:50:00Z'), replyNeeded: true, noReplyReason: null, reply: { status: 'DRAFT' }, _count: { files: 0 } },
    ]);

    await expect(listMails()).resolves.toEqual([
      { id: 'a', fromName: 'x', fromEmail: 'x@p.example', subject: 's', receivedAt: '2026-12-10T05:50:00.000Z', replyNeeded: false, noReplyReason: 'SPAM', attachmentCount: 2, replyStatus: null, threadSize: 1, followUp: false },
      { id: 'b', fromName: 'y', fromEmail: 'y@police.example', subject: 't', receivedAt: '2026-12-09T05:50:00.000Z', replyNeeded: true, noReplyReason: null, attachmentCount: 0, replyStatus: 'DRAFT', threadSize: 1, followUp: false },
    ]);
    const query = mails.findMany.mock.calls[0][0];
    expect(query.where).toBeUndefined();
    expect(query.orderBy).toEqual({ receivedAt: 'desc' });
    expect(query.select.body).toBeUndefined();
  });

  it('groups a notice and its reminders into one thread', async () => {
    const row = (id: string, messageId: string | null, references: string[], day: number) => ({ id, messageId, references, fromName: 'x', fromEmail: 'x@police.example', subject: id, receivedAt: new Date(`2026-12-${String(day).padStart(2, "0")}T05:00:00Z`), replyNeeded: true, noReplyReason: null, _count: { files: 0 } });
    mails.findMany.mockResolvedValue([
      row('reminder-2', '<r2@police>', ['<notice@police>', '<r1@police>'], 20),
      row('other', '<other@police>', [], 15),
      row('reminder-1', '<r1@police>', ['<notice@police>'], 12),
      row('notice', '<notice@police>', [], 10),
      row('no-id', null, [], 9),
    ]);

    const list = await listMails();

    expect(list.map((m) => [m.id, m.threadSize, m.followUp])).toEqual([
      ['reminder-2', 3, true], ['other', 1, false], ['reminder-1', 3, true], ['notice', 3, false], ['no-id', 1, false],
    ]);
  });

  it('opening a mail lists the other mails of its thread, without their bodies', async () => {
    mails.findUnique.mockReset().mockResolvedValue({ ...ROW, messageId: '<r1@police>', references: ['<notice@police>'], files: [] });
    mails.findMany.mockResolvedValue([
      { id: 'notice', messageId: '<notice@police>', references: [], fromName: 'Insp. X', fromEmail: 'x@police.example', subject: 'Notice', receivedAt: new Date('2026-12-01T05:00:00Z'), replyNeeded: true, noReplyReason: null, reply: { status: 'DRAFT' }, _count: { files: 1 } },
    ]);

    const mail = await openMail('mail-1', VIEWER);

    expect(mails.findMany.mock.calls[0][0].where).toEqual({ id: { not: 'mail-1' }, OR: [{ messageId: '<notice@police>' }, { references: { has: '<notice@police>' } }] });
    expect(mail.thread).toEqual([{ id: 'notice', fromName: 'Insp. X', fromEmail: 'x@police.example', subject: 'Notice', receivedAt: '2026-12-01T05:00:00.000Z', replyNeeded: true, noReplyReason: null, attachmentCount: 1, replyStatus: 'DRAFT' }]);
    expect(mail).toMatchObject({ threadSize: 2, followUp: true });
    expect(mail.thread[0]).not.toHaveProperty('body');
    expect(record).toHaveBeenCalledTimes(1); // only the mail opened is recorded as viewed
  });

  it('opening a mail returns its body and files, and records who opened it', async () => {
    mails.findMany.mockResolvedValue([]);
    mails.findUnique.mockReset().mockResolvedValue({
      ...ROW, replyNeeded: true, classifierReason: 'Police notice.',
      files: [fileRow({}), fileRow({ id: 'f1', position: 1, fileName: 'notice.pdf', contentType: 'application/pdf', sizeBytes: 15 })],
    });

    const mail = await openMail('mail-1', VIEWER);

    expect(mail).toMatchObject({
      id: 'mail-1', body: PARSED.body, cc: 'sho@police.example', replyNeeded: true, attachmentCount: 1,
      original: { id: 'file-0', name: 'original.eml', status: 'SAVED' },
      attachments: [{ id: 'f1', name: 'notice.pdf', contentType: 'application/pdf', size: 15, status: 'SAVED' }],
    });
    expect(mail).not.toHaveProperty('bodyHtml');
    expect(mail).not.toHaveProperty('headers');
    expect(record).toHaveBeenCalledWith({ event: 'MAIL_VIEWED', incomingMailId: 'mail-1', actorType: 'USER', actorName: 'Sneha Reddy', ipAddress: '10.0.0.5', userId: 'user-1' });
  });

  it('keeps the name when the token names a user that is gone', async () => {
    mails.findUnique.mockReset().mockResolvedValue({ ...ROW, files: [] });
    mails.findMany.mockResolvedValue([]);
    record
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', { code: 'P2003', clientVersion: '5.22.0' }))
      .mockResolvedValueOnce('event-id');

    await openMail('mail-1', VIEWER);

    expect(record.mock.calls[1][0]).toMatchObject({ userId: null, actorName: 'Sneha Reddy' });
  });

  it('answers 404 for an unknown mail', async () => {
    mails.findUnique.mockReset().mockResolvedValue(null);
    await expect(openMail('nope', VIEWER)).rejects.toMatchObject({ status: 404, code: 'LEA_MAIL_NOT_FOUND' });
    expect(record).not.toHaveBeenCalled();
  });

  it('opens a stored file and records it; refuses a file that was not stored', async () => {
    files.findFirst.mockResolvedValue(fileRow({ id: 'f1', position: 1, fileName: 'notice.pdf', storagePath: '/lea/f1.pdf' }));
    store.open.mockResolvedValue(Readable.from([PDF]));

    const file = await openMailFile('mail-1', 'f1', VIEWER);

    expect(file.fileName).toBe('notice.pdf');
    expect(getFileStore).toHaveBeenCalledWith('FOLDER');
    expect(store.open).toHaveBeenCalledWith({ storagePath: '/lea/f1.pdf', storageFileId: null });
    expect(files.findFirst.mock.calls[0][0].where).toEqual({ id: 'f1', incomingMailId: 'mail-1' });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ event: 'FILE_OPENED', incomingFileId: 'f1', after: { fileName: 'notice.pdf' } }));

    files.findFirst.mockResolvedValue(fileRow({ storageStatus: 'SKIPPED', storageProvider: null, storagePath: null }));
    await expect(openMailFile('mail-1', 'f2', VIEWER)).rejects.toMatchObject({ status: 409, code: 'LEA_FILE_NOT_STORED' });
  });
});

describe('storage names', () => {
  it('files a mail under the date it arrived, in India time', () => {
    expect(dayFolder(new Date('2026-12-31T20:00:00Z'))).toBe('2027-01-01');
    expect(dayFolder(new Date('2026-12-10T05:50:00Z'))).toBe('2026-12-10');
  });

  it('names a file by its row id with a plain extension only', () => {
    expect(storageName('id1', 'Notice u-s 94.PDF')).toBe('id1.pdf');
    expect(storageName('id1', 'original.eml')).toBe('id1.eml');
    expect(storageName('id1', 'no-extension')).toBe('id1');
    expect(storageName('id1', 'evil.p<h>p')).toBe('id1');
  });
});
