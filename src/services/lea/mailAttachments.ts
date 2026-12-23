import type Anthropic from '@anthropic-ai/sdk';
import type { Readable } from 'stream';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import type { LeaIncomingMailFile } from '@prisma/client';
import { getFileStore } from './fileStore';

// A mail's attachments as the reply model reads them: PDFs as documents, images (scanned notices)
// as images, Excel and Word files as text. Anything else is only named. Size limits keep one
// reply's request bounded.

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

export interface AttachmentsForModel {
  blocks: Block[];
  /** One line per attachment: what was sent, or why not */
  notes: string[];
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function readAll(stream: Readable, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) { stream.destroy(); return null; }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const kindOf = (f: LeaIncomingMailFile): 'pdf' | 'image' | 'xlsx' | 'docx' | 'text' | 'other' => {
  const type = f.contentType.toLowerCase().split(';')[0].trim();
  const ext = f.fileName.toLowerCase().split('.').pop() ?? '';
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (IMAGE_TYPES.has(type) || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image';
  if (type === XLSX || ext === 'xlsx') return 'xlsx';
  if (type === DOCX || ext === 'docx') return 'docx';
  if (type.startsWith('text/') || ['txt', 'csv', 'htm', 'html'].includes(ext)) return 'text';
  return 'other';
};

const imageType = (f: LeaIncomingMailFile): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' => {
  const t = f.contentType.toLowerCase();
  if (IMAGE_TYPES.has(t)) return t as 'image/png';
  const ext = f.fileName.toLowerCase().split('.').pop();
  return ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
};

export async function xlsxText(content: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(content as unknown as ArrayBuffer);
  const out: string[] = [];
  wb.eachSheet((ws) => {
    out.push(`[Sheet: ${ws.name}]`);
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      if (n > 2000) return;
      const values = (row.values as unknown[]).slice(1).map((v) => {
        if (v === null || v === undefined) return '';
        if (typeof v === 'object' && v !== null && 'text' in v) return String((v as { text: unknown }).text);
        if (typeof v === 'object' && v !== null && 'result' in v) return String((v as { result: unknown }).result);
        if (v instanceof Date) return v.toISOString().slice(0, 10);
        return String(v);
      });
      out.push(values.join('\t'));
    });
  });
  return out.join('\n');
}

const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export async function docxText(content: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(content);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (!xml) throw new Error('not a Word document');
  return decodeXml(xml.replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim();
}

const htmlText = (s: string) => decodeXml(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').trim();

export interface AttachmentOptions {
  /** Says which mail the files came from, e.g. "From the earlier mail of 22-12-2026" */
  source?: string;
  /** Shared across several calls, so all the mails of a thread stay within one size limit */
  budget?: { used: number };
}

export async function attachmentsForModel(files: LeaIncomingMailFile[], options: AttachmentOptions = {}): Promise<AttachmentsForModel> {
  const blocks: Block[] = [];
  const notes: string[] = [];
  const budget = options.budget ?? { used: 0 };
  const from = options.source ? `${options.source}: ` : '';
  for (const f of [...files].filter((x) => x.position > 0).sort((a, b) => a.position - b.position)) {
    const label = `${from}${f.fileName} (${f.contentType})`;
    if (f.storageStatus !== 'SAVED' || !f.storageProvider || !f.storagePath) { notes.push(`${label}: not stored, so not available`); continue; }
    const kind = kindOf(f);
    if (kind === 'other') { notes.push(`${label}: this file type cannot be read`); continue; }
    if (budget.used + f.sizeBytes > MAX_TOTAL_BYTES) { notes.push(`${label}: not sent (too much attached in total)`); continue; }
    let content: Buffer | null;
    try {
      content = await readAll(await getFileStore(f.storageProvider).open({ storagePath: f.storagePath, storageFileId: f.storageFileId }), MAX_FILE_BYTES);
    } catch (err) {
      notes.push(`${label}: could not be read from storage (${err instanceof Error ? err.message : err})`);
      continue;
    }
    if (!content) { notes.push(`${label}: not sent (larger than 10 MB)`); continue; }
    budget.used += content.length;
    try {
      if (kind === 'pdf') {
        blocks.push({ type: 'document', title: `${from}${f.fileName}`, source: { type: 'base64', media_type: 'application/pdf', data: content.toString('base64') } });
        notes.push(`${label}: attached as a PDF document`);
      } else if (kind === 'image') {
        blocks.push({ type: 'text', text: `Attachment: ${from}${f.fileName}` });
        blocks.push({ type: 'image', source: { type: 'base64', media_type: imageType(f), data: content.toString('base64') } });
        notes.push(`${label}: attached as an image`);
      } else {
        const raw = kind === 'xlsx' ? await xlsxText(content) : kind === 'docx' ? await docxText(content) : /html/i.test(f.contentType) || /\.html?$/i.test(f.fileName) ? htmlText(content.toString('utf8')) : content.toString('utf8');
        const text = raw.length > MAX_TEXT_CHARS ? `${raw.slice(0, MAX_TEXT_CHARS)}\n[... cut: ${raw.length - MAX_TEXT_CHARS} more characters ...]` : raw;
        blocks.push({ type: 'document', title: `${from}${f.fileName}`, source: { type: 'text', media_type: 'text/plain', data: text || '(empty)' } });
        notes.push(`${label}: attached as text`);
      }
    } catch (err) {
      notes.push(`${label}: could not be read (${err instanceof Error ? err.message : err})`);
    }
  }
  return { blocks, notes };
}
