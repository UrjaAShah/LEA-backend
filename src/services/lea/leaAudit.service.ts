import crypto from 'crypto';
import type { LeaActorType, LeaAuditEventType, Prisma } from '@prisma/client';
import { db } from '../../config/database';

// The LEA audit trail (lea_audit_events): one row per step on a mail. Rows are only ever added
// (a database trigger refuses edits and deletes) and form one hash chain: each row's hash covers
// its content and the previous row's hash, so a row changed or removed directly in the database
// breaks the chain from that point on.
//
// Writers take a transaction-scoped advisory lock, so two steps never chain onto the same row,
// and occurredAt always moves forward, so "the previous row" is simply the latest one.
// The hash leaves out userId, incomingFileId and outgoingFileId: the database empties those
// links when the user or file row is deleted, which must not break the chain.

export interface LeaAuditInput {
  event: LeaAuditEventType;
  actorType: LeaActorType;
  actorName: string;
  incomingMailId: string;
  userId?: string | null;
  outgoingMailId?: string | null;
  incomingFileId?: string | null;
  outgoingFileId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
  ipAddress?: string | null;
}

export const MAIL_READER = 'mail reader';

// Any fixed number; only LEA audit writers use it
const CHAIN_LOCK = 7242001;

/** JSON with object keys sorted at every level, so jsonb's own key order cannot change a hash */
export function stableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface HashedFields {
  id: string;
  occurredAt: Date;
  event: string;
  actorType: string;
  actorName: string;
  incomingMailId: string;
  outgoingMailId: string | null;
  before: unknown;
  after: unknown;
  ipAddress: string | null;
  prevHash: string | null;
}

/** The row hash: also used to verify the chain later */
export function leaAuditHash(f: HashedFields): string {
  return crypto.createHash('sha256').update(stableJson(f)).digest('hex');
}

type Tx = Prisma.TransactionClient;

/** Adds one step inside the caller's transaction, so it commits or rolls back with the change it records */
export async function appendLeaEvent(tx: Tx, input: LeaAuditInput): Promise<string> {
  await tx.$queryRawUnsafe(`SELECT 1 FROM pg_advisory_xact_lock(${CHAIN_LOCK})`);
  const last = await tx.leaAuditEvent.findFirst({
    orderBy: { occurredAt: 'desc' },
    select: { hash: true, occurredAt: true },
  });
  const now = Date.now();
  const occurredAt = new Date(last ? Math.max(now, last.occurredAt.getTime() + 1) : now);
  const fields: HashedFields = {
    id: crypto.randomUUID(),
    occurredAt,
    event: input.event,
    actorType: input.actorType,
    actorName: input.actorName,
    incomingMailId: input.incomingMailId,
    outgoingMailId: input.outgoingMailId ?? null,
    before: input.before ?? null,
    after: input.after ?? null,
    ipAddress: input.ipAddress ?? null,
    prevHash: last?.hash ?? null,
  };
  await tx.leaAuditEvent.create({
    data: {
      id: fields.id,
      occurredAt,
      event: input.event,
      actorType: input.actorType,
      actorName: input.actorName,
      userId: input.userId ?? null,
      incomingMailId: input.incomingMailId,
      outgoingMailId: fields.outgoingMailId,
      incomingFileId: input.incomingFileId ?? null,
      outgoingFileId: input.outgoingFileId ?? null,
      before: input.before ?? undefined,
      after: input.after ?? undefined,
      ipAddress: fields.ipAddress,
      prevHash: fields.prevHash,
      hash: leaAuditHash(fields),
    },
  });
  return fields.id;
}

/** Adds one step on its own */
export async function recordLeaEvent(input: LeaAuditInput): Promise<string> {
  return db.$transaction((tx) => appendLeaEvent(tx, input), { timeout: 15_000 });
}
