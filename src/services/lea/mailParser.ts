import crypto from 'crypto';
import { simpleParser, type AddressObject } from 'mailparser';

// Turns a raw e-mail from the LEA mailbox into the fields stored in lea_incoming_mails, plus the
// attachments to store as files. The body is kept as plain text (HTML-only mails are converted by
// mailparser); the HTML is kept as received but never shown. Headers are kept raw, in order.

export interface MailHeader {
  name: string;
  value: string;
}

export interface ParsedAttachment {
  name: string;
  contentType: string;
  size: number;
  content: Buffer;
}

export interface ParsedLeaMail {
  messageId: string;
  /** Message-IDs this mail follows up: the References header, plus In-Reply-To when not already in it */
  references: string[];
  fromName: string;
  fromEmail: string;
  /** Not stored as a column (it stays in headers), but the screen uses it to spot forged mail */
  replyTo: string | null;
  to: string;
  cc: string | null;
  subject: string;
  body: string;
  bodyHtml: string | null;
  headers: MailHeader[];
  attachments: ParsedAttachment[];
  receivedAt: Date;
}

// Postgres text columns cannot hold NUL characters
const clean = (text: string) => text.replace(/\u0000/g, '');

const addressText = (value?: AddressObject | AddressObject[]) =>
  (Array.isArray(value) ? value : value ? [value] : []).map((a) => a.text).join(', ');

const validDate = (d?: Date) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d : undefined);

/** Header lines as received ("Name: value"), unfolded, in their original order */
function rawHeaders(lines: ReadonlyArray<{ key: string; line: string }>): MailHeader[] {
  return lines.map(({ key, line }) => {
    const colon = line.indexOf(':');
    return {
      name: clean(colon > 0 ? line.slice(0, colon).trim() : key),
      value: clean((colon > 0 ? line.slice(colon + 1) : line).replace(/\r?\n[ \t]+/g, ' ').trim()),
    };
  });
}

/** arrivedAt: the mailbox's own arrival time, used when the mail has no usable Date header */
export async function parseLeaMail(source: Buffer, arrivedAt?: Date): Promise<ParsedLeaMail> {
  const mail = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const sender = mail.from?.value[0];
  const references = mail.references ? (Array.isArray(mail.references) ? [...mail.references] : [mail.references]) : [];
  // Some mail programs send only In-Reply-To; it still links the mail to its thread
  if (mail.inReplyTo && !references.some((r) => clean(r) === clean(mail.inReplyTo!))) references.push(mail.inReplyTo);
  const messageId = mail.messageId
    // Without a Message-ID the content hash keeps the mail from being taken twice
    ?? `<sha256-${crypto.createHash('sha256').update(source).digest('hex')}@lea.eyoris.missing>`;
  const cc = clean(addressText(mail.cc));
  const replyTo = clean(addressText(mail.replyTo));

  return {
    messageId: clean(messageId),
    references: references.map(clean),
    fromName: clean(sender?.name || sender?.address || '(unknown sender)'),
    fromEmail: clean(sender?.address || ''),
    replyTo: replyTo || null,
    to: clean(addressText(mail.to)),
    cc: cc || null,
    subject: clean(mail.subject?.trim() || '(no subject)'),
    body: clean((mail.text || '').trim()),
    bodyHtml: typeof mail.html === 'string' && mail.html.trim() ? clean(mail.html) : null,
    headers: rawHeaders(mail.headerLines),
    // Inline images of an HTML body (signatures, logos) are not attachments
    attachments: mail.attachments
      .filter((a) => !a.related)
      .map((a) => ({ name: clean(a.filename || 'attachment'), contentType: a.contentType, size: a.size, content: a.content })),
    receivedAt: validDate(mail.date) ?? validDate(arrivedAt) ?? new Date(),
  };
}
