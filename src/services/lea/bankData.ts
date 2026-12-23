import { Pool, types as pgTypes, type CustomTypesConfig, type QueryArrayConfig, type QueryArrayResult } from 'pg';
import { env } from '../../config/env';

// The bank's data, as replies see it: LEA_BANK_DATABASE_URL, a login that can only read (on the
// mock bank: lea_bank_reader on lea_mock_bank). Model-written SQL runs here, so every query is
// checked to be a single SELECT, runs in a READ ONLY transaction with a timeout, and is sent with
// the extended protocol, which refuses more than one statement. The login's own rights are the
// real guard; these checks only stop mistakes early with a clear message.

export interface BankColumn { name: string; typeId: number }
export interface BankResult { columns: BankColumn[]; rows: unknown[][] }

export const TYPE = { int8: 20, int2: 21, int4: 23, float4: 700, float8: 701, numeric: 1700, bool: 16, date: 1082, time: 1083, timestamp: 1114, timestamptz: 1184 } as const;

// Dates, times and decimals come back as the database wrote them, so nothing shifts with the
// server's time zone and no rupee amount turns into a float
const AS_TEXT = new Set<number>([TYPE.int8, TYPE.numeric, TYPE.date, TYPE.time, TYPE.timestamp, TYPE.timestamptz]);
const typeParsers: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => (AS_TEXT.has(oid) ? (v: string) => v : pgTypes.getTypeParser(oid, format))) as CustomTypesConfig['getTypeParser'],
};

let pool: Pool | null = null;
const getPool = () => {
  pool ??= new Pool({ connectionString: env.LEA_BANK_DATABASE_URL, max: 3, types: typeParsers, idleTimeoutMillis: 30_000 });
  return pool;
};

export const bankDataProblem = (): string | null => (env.LEA_BANK_DATABASE_URL ? null : 'LEA_BANK_DATABASE_URL is not set (the read-only login to the bank\'s data)');

/** Why a query is refused before it reaches the database, or null when it may run */
export function checkSql(sql: string): string | null {
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim().replace(/;\s*$/, '');
  if (!text) return 'The query is empty';
  if (!/^(select|with)\b/i.test(text)) return 'Only a single SELECT (or WITH ... SELECT) query is allowed';
  if (text.length > 20_000) return 'The query is too long';
  return null;
}

export class BankQueryError extends Error {}

export async function runBankQuery(sql: string): Promise<BankResult> {
  const refused = checkSql(sql);
  if (refused) throw new BankQueryError(refused);
  const maxRows = Number(env.LEA_REPLY_MAX_ROWS);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15s'");
    // extended protocol: the server refuses a string holding more than one statement
    const config = { text: sql.trim().replace(/;\s*$/, ''), rowMode: 'array', queryMode: 'extended' } as QueryArrayConfig & { queryMode: 'extended' };
    const res: QueryArrayResult = await client.query(config);
    await client.query('ROLLBACK');
    if (res.rows.length > maxRows) throw new BankQueryError(`The query returned ${res.rows.length} rows, more than the limit of ${maxRows}: narrow it down (for example a shorter period)`);
    return { columns: res.fields.map((f) => ({ name: f.name, typeId: f.dataTypeID })), rows: res.rows as unknown[][] };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err instanceof BankQueryError) throw err;
    throw new BankQueryError(err instanceof Error ? err.message : String(err));
  } finally {
    client.release();
  }
}

let schemaCache: string | null = null;

/** The tables and columns the model may query, with the descriptions stored in the database */
export async function bankSchemaText(): Promise<string> {
  if (schemaCache) return schemaCache;
  const client = await getPool().connect();
  try {
    const cols = await client.query(`
      SELECT c.table_name, c.column_name, c.data_type,
             obj_description(format('public.%I', c.table_name)::regclass, 'pg_class') AS table_comment,
             col_description(format('public.%I', c.table_name)::regclass, c.ordinal_position) AS column_comment
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name, c.ordinal_position`);
    const cons = await client.query(`
      SELECT cl.relname AS table_name, con.contype, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = 'public' AND con.contype IN ('c', 'f', 'p')
      ORDER BY cl.relname, con.contype`);
    const tables = new Map<string, { comment: string | null; lines: string[] }>();
    for (const r of cols.rows) {
      const t = tables.get(r.table_name) ?? { comment: r.table_comment, lines: [] };
      t.lines.push(`  ${r.column_name} ${r.data_type}${r.column_comment ? `  -- ${r.column_comment}` : ''}`);
      tables.set(r.table_name, t);
    }
    for (const r of cons.rows) {
      const t = tables.get(r.table_name);
      if (!t) continue;
      const kind = r.contype === 'p' ? 'primary key' : r.contype === 'f' ? 'foreign key' : 'check';
      t.lines.push(`  ${kind}: ${String(r.def).replace(/\s+/g, ' ')}`);
    }
    schemaCache = [...tables.entries()].map(([name, t]) => `TABLE ${name}${t.comment ? ` -- ${t.comment}` : ''}\n${t.lines.join('\n')}`).join('\n\n');
    return schemaCache;
  } finally {
    client.release();
  }
}

export async function closeBankData(): Promise<void> {
  const p = pool;
  pool = null;
  schemaCache = null;
  if (p) await p.end();
}
