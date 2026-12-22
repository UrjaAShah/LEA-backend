// /api/lea through the real Express app, with Prisma and the audit trail mocked: who may use the
// desk (from a bank.config.json written for this test), what each route returns, and downloads.
import fs from 'fs';
import os from 'os';
import path from 'path';

const CONFIG_FILE = path.join(os.tmpdir(), `eyoris-bank-config-lea-${process.pid}.json`);
fs.writeFileSync(CONFIG_FILE, JSON.stringify({ leaDesk: { visibleToRoles: ['aml_central', 'investigator'] } }));
process.env.BANK_CONFIG_FILE = CONFIG_FILE;

const FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'eyoris-lea-http-'));
process.env.LEA_FILES_DIR = FILES_DIR;
// Fixed here, whatever a developer's .env says (dotenv does not override variables already set)
process.env.LEA_INBOX_ENABLED = 'false';
process.env.LEA_FILE_STORAGE = 'folder';
process.env.LEA_CLASSIFIER = 'claude';

jest.mock('../src/config/database', () => ({
  db: {
    leaIncomingMail: { findMany: jest.fn(), findUnique: jest.fn() },
    leaIncomingMailFile: { findFirst: jest.fn() },
  },
}));
jest.mock('../src/services/lea/leaAudit.service', () => ({ recordLeaEvent: jest.fn(), appendLeaEvent: jest.fn(), MAIL_READER: 'mail reader' }));

import type { AddressInfo } from 'net';
import type { Server } from 'http';
import * as jwt from 'jsonwebtoken';
import { db } from '../src/config/database';
import { recordLeaEvent } from '../src/services/lea/leaAudit.service';
import { createApp } from '../src/server';

const mails = (db as unknown as { leaIncomingMail: Record<string, jest.Mock> }).leaIncomingMail;
const files = (db as unknown as { leaIncomingMailFile: Record<string, jest.Mock> }).leaIncomingMailFile;
const record = recordLeaEvent as jest.Mock;

const token = (role: string) =>
  jwt.sign({ userId: 'user-1', role, branchCode: 'HO', name: 'Test Officer' }, process.env.JWT_SECRET!, { expiresIn: '1h' });

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(CONFIG_FILE, { force: true });
  fs.rmSync(FILES_DIR, { recursive: true, force: true });
});
beforeEach(() => {
  jest.resetAllMocks();
  record.mockResolvedValue('event-id');
});

const call = async (method: string, url: string, role: string | null) => {
  const res = await fetch(`${base}${url}`, { method, headers: role ? { Authorization: `Bearer ${token(role)}` } : {} });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: { code: string } } };
};

it('requires a login', async () => {
  expect((await call('GET', '/api/lea/status', null)).status).toBe(401);
});

it('/status tells a role outside bank.config.json only that it cannot view the desk', async () => {
  const { status, body } = await call('GET', '/api/lea/status', 'branch_staff');
  expect(status).toBe(200);
  expect(body.data).toEqual({ canView: false });
});

it('/status gives a listed role the mailbox, file storage and classifier state', async () => {
  const { body } = await call('GET', '/api/lea/status', 'aml_central');
  expect(body.data).toMatchObject({
    canView: true,
    classifier: 'claude',
    inbox: { enabled: false, connected: false, folder: 'INBOX', processedLabel: 'LEA desk' },
    storage: { provider: 'FOLDER', ready: true, problem: null },
  });
});

it('refuses the mail routes to roles outside bank.config.json', async () => {
  expect((await call('GET', '/api/lea/mails', 'branch_staff')).status).toBe(403);
  expect((await call('GET', '/api/lea/mails/x', 'analyst')).status).toBe(403);
  expect((await call('GET', '/api/lea/mails/x/files/y', 'analyst')).status).toBe(403);
  expect((await call('POST', '/api/lea/inbox/check', 'circle_office')).status).toBe(403);
  expect(mails.findMany).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
});

it('lists every mail with its reply answer', async () => {
  mails.findMany.mockResolvedValue([
    { id: 'a', fromName: 'Insp. R. Deshmukh', fromEmail: 'insp@police.example', subject: 'Notice', receivedAt: new Date('2026-12-10T05:50:00Z'), replyNeeded: true, noReplyReason: null, _count: { files: 1 } },
    { id: 'b', fromName: 'News', fromEmail: 'news@shop.example', subject: 'Sale', receivedAt: new Date('2026-12-09T05:50:00Z'), replyNeeded: false, noReplyReason: 'SPAM', _count: { files: 0 } },
  ]);

  const { status, body } = await call('GET', '/api/lea/mails', 'investigator');

  expect(status).toBe(200);
  expect(body.data.map((m: { id: string; replyNeeded: boolean; noReplyReason: string | null }) => [m.id, m.replyNeeded, m.noReplyReason])).toEqual([['a', true, null], ['b', false, 'SPAM']]);
});

it('opening a mail records the officer who opened it', async () => {
  mails.findUnique.mockResolvedValue({
    id: 'a', fromName: 'x', fromEmail: 'x@police.example', to: 'test@eyoris.com', cc: null, subject: 's', body: 'b',
    receivedAt: new Date('2026-12-10T05:50:00Z'), replyNeeded: true, noReplyReason: null, classifierReason: 'Police notice.', files: [],
  });

  const { status, body } = await call('GET', '/api/lea/mails/a', 'aml_central');

  expect(status).toBe(200);
  expect(body.data).toMatchObject({ id: 'a', body: 'b', attachments: [], original: null });
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ event: 'MAIL_VIEWED', userId: 'user-1', actorName: 'Test Officer', incomingMailId: 'a' }));
});

it('answers 404 for an unknown mail', async () => {
  mails.findUnique.mockResolvedValue(null);
  const { status, body } = await call('GET', '/api/lea/mails/nope', 'aml_central');
  expect(status).toBe(404);
  expect(body.error!.code).toBe('LEA_MAIL_NOT_FOUND');
});

it('downloads a stored file as an attachment, never inline', async () => {
  const stored = path.join(FILES_DIR, 'f1.pdf');
  fs.writeFileSync(stored, '%PDF-1.4 notice');
  files.findFirst.mockResolvedValue({
    id: 'f1', incomingMailId: 'a', position: 1, fileName: 'नोटिस "94".pdf', contentType: 'application/pdf', sizeBytes: 15,
    storageStatus: 'SAVED', storageProvider: 'FOLDER', storagePath: stored, storageFileId: null,
  });

  const res = await fetch(`${base}/api/lea/mails/a/files/f1`, { headers: { Authorization: `Bearer ${token('aml_central')}` } });

  expect(res.status).toBe(200);
  expect(await res.text()).toBe('%PDF-1.4 notice');
  expect(res.headers.get('content-type')).toBe('application/pdf');
  expect(res.headers.get('content-disposition')).toBe(`attachment; filename="_____ _94_.pdf"; filename*=UTF-8''${encodeURIComponent('नोटिस "94".pdf')}`);
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ event: 'FILE_OPENED', incomingFileId: 'f1' }));
});

it('/inbox/check says the reader is off when LEA_INBOX_ENABLED is not true', async () => {
  const { status, body } = await call('POST', '/api/lea/inbox/check', 'aml_central');
  expect(status).toBe(409);
  expect(body.error!.code).toBe('LEA_INBOX_OFF');
});
