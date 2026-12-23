import ExcelJS from 'exceljs';
import { TYPE, type BankColumn } from './bankData';

// One Excel file per item a reply answers (a statement, KYC details, IP logins...): two lines
// saying what it is, then the query's rows under a bold, filterable header.

export interface ReplyWorkbookSpec {
  bankName: string;
  title: string;
  theirReference: string;
  preparedAt: string;
  columns: BankColumn[];
  rows: unknown[][];
}

const NUMBER_TYPES = new Set<number>([TYPE.int2, TYPE.int4, TYPE.int8, TYPE.float4, TYPE.float8, TYPE.numeric]);
const HEADER_ROW = 4;

function cellValue(value: unknown, typeId: number): string | number | null {
  if (value === null || value === undefined) return null;
  if (NUMBER_TYPES.has(typeId)) {
    const n = Number(value);
    return Number.isFinite(n) && (typeId !== TYPE.int8 || Number.isSafeInteger(n)) ? n : String(value);
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Excel sheet names: at most 31 characters, none of []:*?/\ */
export const sheetName = (title: string) => (title.replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Data');

/** A safe, unique file name ending in .xlsx */
export function replyFileName(name: string, used: Set<string>): string {
  const base = name.replace(/\.xlsx$/i, '').replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, '_').replace(/\s+/g, ' ').replace(/^[ ._-]+|[ ._-]+$/g, '').slice(0, 90) || 'Data';
  let candidate = `${base}.xlsx`;
  for (let i = 2; used.has(candidate.toLowerCase()); i += 1) candidate = `${base} (${i}).xlsx`;
  used.add(candidate.toLowerCase());
  return candidate;
}

export async function buildReplyWorkbook(spec: ReplyWorkbookSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = `${spec.bankName} LEA desk`;
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetName(spec.title), { views: [{ state: 'frozen', ySplit: HEADER_ROW }] });

  ws.getCell('A1').value = `${spec.bankName} - ${spec.title}`;
  ws.getCell('A1').font = { bold: true, size: 13 };
  ws.getCell('A2').value = `Reference: ${spec.theirReference} | Prepared on ${spec.preparedAt} | ${spec.rows.length} row${spec.rows.length === 1 ? '' : 's'}`;
  ws.getCell('A2').font = { italic: true, color: { argb: 'FF555555' } };

  const header = ws.getRow(HEADER_ROW);
  spec.columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c.name;
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF8899AA' } } };
  });

  spec.rows.forEach((row, r) => {
    const line = ws.getRow(HEADER_ROW + 1 + r);
    spec.columns.forEach((c, i) => {
      const cell = line.getCell(i + 1);
      cell.value = cellValue(row[i], c.typeId);
      if (typeof cell.value === 'number') cell.numFmt = c.typeId === TYPE.numeric || c.typeId === TYPE.float4 || c.typeId === TYPE.float8 ? '#,##0.00' : '0';
    });
  });

  spec.columns.forEach((c, i) => {
    let width = c.name.length;
    for (const row of spec.rows.slice(0, 500)) {
      const v = cellValue(row[i], c.typeId);
      width = Math.max(width, v === null ? 0 : typeof v === 'number' ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }).length + 1 : String(v).length);
    }
    ws.getColumn(i + 1).width = Math.min(60, Math.max(8, width + 2));
  });
  if (spec.columns.length > 0) ws.autoFilter = { from: { row: HEADER_ROW, column: 1 }, to: { row: HEADER_ROW, column: spec.columns.length } };

  return Buffer.from(await wb.xlsx.writeBuffer());
}
