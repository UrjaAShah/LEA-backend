// Fills the LEA test mailbox with the test mails in testMails.ts. Never sends mail:
// messages are added straight into the mailbox over IMAP (APPEND).
//
//   npm run lea:seed -- --dry-run [--out <dir>]  write the mails as .eml files, touch no mailbox
//   npm run lea:seed                              add the mails to the inbox (refuses if seeded mails exist)
//   npm run lea:seed -- --reset                   move earlier seeded mails to Trash, then add a fresh set
//
// Reads LEA_IMAP_HOST, LEA_IMAP_PORT, LEA_IMAP_USER, LEA_IMAP_PASS from .env.

import 'dotenv/config';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer';
import { buildTestMails, SEED_HEADER, SEED_HEADER_VALUE, TestMail } from './testMails';

// Test mails may only ever go into these mailboxes.
const ALLOWED_MAILBOXES = ['test@eyoris.com'];

function fail(message: string): never {
  console.error(`lea:seed: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const opts = { dryRun: false, reset: false, out: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') opts.dryRun = true;
    else if (argv[i] === '--reset') opts.reset = true;
    else if (argv[i] === '--out' && argv[i + 1]) opts.out = argv[++i];
    else fail(`unknown argument "${argv[i]}". Use --dry-run [--out <dir>] or --reset.`);
  }
  if (opts.dryRun && opts.reset) fail('--dry-run and --reset cannot be used together');
  if (opts.out && !opts.dryRun) fail('--out only applies to --dry-run');
  return opts;
}

function compose(mail: TestMail, to: string): Promise<Buffer> {
  return new MailComposer({
    from: mail.from,
    to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    date: mail.date,
    messageId: mail.messageId,
    inReplyTo: mail.inReplyTo,
    references: mail.inReplyTo,
    headers: { [SEED_HEADER]: SEED_HEADER_VALUE },
  }).compile().build();
}

function describe(mail: TestMail): string {
  const when = mail.date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  return `#${String(mail.no).padStart(2, '0')}  ${when}  ${mail.from.name}\n     ${mail.subject}`;
}

async function findSeeded(client: ImapFlow, mailbox: string): Promise<number[]> {
  const lock = await client.getMailboxLock(mailbox, { readOnly: true });
  try {
    if (!client.mailbox || client.mailbox.exists === 0) return [];
    const marker = new RegExp(`^${SEED_HEADER}:\\s*${SEED_HEADER_VALUE}\\s*$`, 'im');
    const uids: number[] = [];
    for await (const msg of client.fetch('1:*', { uid: true, headers: [SEED_HEADER] })) {
      if (msg.headers && marker.test(msg.headers.toString('utf8'))) uids.push(msg.uid);
    }
    return uids;
  } finally {
    lock.release();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const user = (process.env.LEA_IMAP_USER || '').trim();
  if (!user) fail('LEA_IMAP_USER is not set in .env');
  if (!ALLOWED_MAILBOXES.includes(user.toLowerCase())) {
    fail(`refusing to put test mails into ${user}; allowed: ${ALLOWED_MAILBOXES.join(', ')}`);
  }

  const now = new Date();
  const mails = buildTestMails(now, now.getTime().toString(36));
  const notExample = mails.filter((m) => !m.from.address.toLowerCase().endsWith('.example'));
  if (notExample.length) fail(`sender addresses must end in .example: ${notExample.map((m) => m.from.address).join(', ')}`);
  const raws = await Promise.all(mails.map((m) => compose(m, user)));

  if (opts.dryRun) {
    const outDir = path.resolve(opts.out || path.join(os.tmpdir(), 'eyoris-lea-seed'));
    fs.mkdirSync(outDir, { recursive: true });
    mails.forEach((m, i) => {
      fs.writeFileSync(path.join(outDir, `${String(m.no).padStart(2, '0')}-${m.slug}.eml`), raws[i]);
      console.log(describe(m));
    });
    console.log(`\nDry run: wrote ${mails.length} .eml files to ${outDir}. No mailbox was touched.`);
    return;
  }

  const host = process.env.LEA_IMAP_HOST || 'imap.gmail.com';
  const port = Number(process.env.LEA_IMAP_PORT || 993);
  const pass = (process.env.LEA_IMAP_PASS || '').replace(/\s+/g, '');
  if (!pass) fail('LEA_IMAP_PASS is not set in .env');

  const client = new ImapFlow({ host, port, secure: true, auth: { user, pass }, logger: false });
  try {
    await client.connect();
  } catch (err: any) {
    fail(`could not sign in to ${user} on ${host}: ${err.responseText || err.message}`);
  }

  try {
    const folders = await client.list();
    const allMail = folders.find((f) => f.specialUse === '\\All');
    const trash = folders.find((f) => f.specialUse === '\\Trash');
    if (!allMail || !trash) fail('could not find the All Mail and Trash folders (this script expects a Gmail mailbox)');

    const existing = await findSeeded(client, allMail.path);
    if (existing.length && !opts.reset) {
      fail(`${existing.length} seeded mails are already in ${user}. Run with --reset to replace them.`);
    }
    if (existing.length) {
      const lock = await client.getMailboxLock(allMail.path);
      try {
        await client.messageMove(existing, trash.path, { uid: true });
      } finally {
        lock.release();
      }
      console.log(`Moved ${existing.length} earlier seeded mails to ${trash.path}.`);
    }

    for (let i = 0; i < mails.length; i++) {
      await client.append('INBOX', raws[i], [], mails[i].date);
      console.log(describe(mails[i]));
    }
    console.log(`\nAdded ${mails.length} unread test mails to the inbox of ${user}.`);
  } finally {
    await client.logout();
  }
}

main().catch((err) => fail(err?.message || String(err)));
