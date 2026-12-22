// The LEA audit trail: one writer at a time, each row chained to the one before, time moving
// forward, and a hash a verifier can recompute from the stored row.
jest.mock('../src/config/database', () => ({ db: { $transaction: jest.fn() } }));

import { db } from '../src/config/database';
import { appendLeaEvent, leaAuditHash, recordLeaEvent, stableJson, type HashedFields } from '../src/services/lea/leaAudit.service';

const fakeTx = (last: { hash: string; occurredAt: Date } | null) => ({
  $queryRawUnsafe: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
  leaAuditEvent: { findFirst: jest.fn().mockResolvedValue(last), create: jest.fn().mockResolvedValue({}) },
});

const STEP = {
  event: 'MAIL_VIEWED' as const,
  actorType: 'USER' as const,
  actorName: 'Sneha Reddy',
  userId: 'user-1',
  incomingMailId: 'mail-1',
  incomingFileId: 'file-1',
  after: { fileName: 'notice.pdf', nested: { b: 2, a: 1 } },
  ipAddress: '10.0.0.5',
};

/** What a verifier reads back from the stored row */
const hashedFieldsOf = (row: Record<string, any>): HashedFields => ({
  id: row.id,
  occurredAt: row.occurredAt,
  event: row.event,
  actorType: row.actorType,
  actorName: row.actorName,
  incomingMailId: row.incomingMailId,
  outgoingMailId: row.outgoingMailId,
  before: row.before ?? null,
  after: row.after ?? null,
  ipAddress: row.ipAddress,
  prevHash: row.prevHash,
});

it('takes the chain lock first, starts the chain, and stores a hash that can be recomputed', async () => {
  const tx = fakeTx(null);

  const id = await appendLeaEvent(tx as never, STEP);

  expect(tx.$queryRawUnsafe.mock.calls[0][0]).toMatch(/pg_advisory_xact_lock\(\d+\)/);
  expect(tx.$queryRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(tx.leaAuditEvent.findFirst.mock.invocationCallOrder[0]);
  const row = tx.leaAuditEvent.create.mock.calls[0][0].data;
  expect(row).toMatchObject({ id, event: 'MAIL_VIEWED', userId: 'user-1', incomingFileId: 'file-1', prevHash: null, outgoingMailId: null });
  expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(row.hash).toBe(leaAuditHash(hashedFieldsOf(row)));
});

it('chains onto the latest row and never goes back in time', async () => {
  const later = new Date(Date.now() + 60_000);
  const tx = fakeTx({ hash: 'a'.repeat(64), occurredAt: later });

  await appendLeaEvent(tx as never, STEP);

  const row = tx.leaAuditEvent.create.mock.calls[0][0].data;
  expect(row.prevHash).toBe('a'.repeat(64));
  expect(row.occurredAt.getTime()).toBe(later.getTime() + 1);
  expect(tx.leaAuditEvent.findFirst.mock.calls[0][0].orderBy).toEqual({ occurredAt: 'desc' });
});

it('the hash survives the links the database may empty, and catches any other change', async () => {
  const tx = fakeTx(null);
  await appendLeaEvent(tx as never, STEP);
  const row = tx.leaAuditEvent.create.mock.calls[0][0].data;
  const fields = hashedFieldsOf(row);

  // userId / incomingFileId / outgoingFileId are not part of the hash
  expect(leaAuditHash(hashedFieldsOf({ ...row, userId: null, incomingFileId: null }))).toBe(row.hash);
  // Everything else is
  expect(leaAuditHash({ ...fields, actorName: 'Someone else' })).not.toBe(row.hash);
  expect(leaAuditHash({ ...fields, after: { fileName: 'other.pdf' } })).not.toBe(row.hash);
  expect(leaAuditHash({ ...fields, prevHash: 'b'.repeat(64) })).not.toBe(row.hash);
  // jsonb returns object keys in its own order: same hash
  expect(leaAuditHash({ ...fields, after: { nested: { a: 1, b: 2 }, fileName: 'notice.pdf' } })).toBe(row.hash);
});

it('stableJson sorts object keys at every level and keeps array order', () => {
  expect(stableJson({ b: 1, a: { d: [2, 1], c: null } })).toBe('{"a":{"c":null,"d":[2,1]},"b":1}');
  expect(stableJson({ a: undefined, b: new Date('2026-12-10T05:50:00Z') })).toBe('{"b":"2026-12-10T05:50:00.000Z"}');
});

it('recordLeaEvent runs one step in its own transaction', async () => {
  const tx = fakeTx(null);
  (db.$transaction as jest.Mock).mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

  await recordLeaEvent(STEP);

  expect((db.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ timeout: 15_000 });
  expect(tx.leaAuditEvent.create).toHaveBeenCalledTimes(1);
});
