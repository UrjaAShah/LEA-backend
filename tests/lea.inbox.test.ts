// One scan of the LEA mailbox against a fake IMAP client: a mail is moved only once it is saved and
// its files are stored, nothing is lost when a step fails, and the folder is locked only briefly.
jest.mock('../src/services/lea/leaMail.service', () => ({
  intakeMail: jest.fn(),
  screenPending: jest.fn(),
}));

import MailComposer from 'nodemailer/lib/mail-composer';
import * as leaMail from '../src/services/lea/leaMail.service';
import { MAX_MAILS_PER_SCAN, takeNewMail, type InboxClient } from '../src/services/lea/leaInbox.service';

const intakeMail = leaMail.intakeMail as jest.Mock;

const rawMail = (n: number) =>
  new MailComposer({
    from: `officer${n}@police.example`,
    to: 'test@eyoris.com',
    subject: `Notice ${n}`,
    text: `Request ${n}`,
    messageId: `<mail-${n}@police.example>`,
  }).compile().build();

function fakeClient(uids: number[] | false) {
  let held = 0;
  const release = jest.fn(() => { held -= 1; });
  const sources = new Map<string, Promise<Buffer>>();
  const client = {
    getMailboxLock: jest.fn(async (path: string) => { held += 1; return { path, release }; }),
    search: jest.fn(async () => uids),
    fetchOne: jest.fn(async (uid: string) => {
      if (!sources.has(uid)) sources.set(uid, rawMail(Number(uid)));
      return { seq: 1, uid: Number(uid), source: await sources.get(uid), internalDate: new Date('2026-12-16T10:00:00Z') };
    }),
    messageMove: jest.fn(async () => ({})),
  };
  return { client, release, inbox: client as unknown as InboxClient, held: () => held };
}

beforeEach(() => {
  jest.resetAllMocks();
  intakeMail.mockImplementation(async (mail: { subject: string }) => ({ id: `id-for-${mail.subject}`, isNew: true, complete: true }));
});

it('takes each new mail with its raw source, then moves it to the label', async () => {
  const { client, inbox, held } = fakeClient([7, 8]);

  const ids = await takeNewMail(inbox, 'INBOX', 'LEA desk');

  expect(ids).toEqual(['id-for-Notice 7', 'id-for-Notice 8']);
  expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX');
  expect(client.search).toHaveBeenCalledWith({ all: true }, { uid: true });
  expect(client.messageMove.mock.calls).toEqual([
    ['7', 'LEA desk', { uid: true }],
    ['8', 'LEA desk', { uid: true }],
  ]);
  // Taken before moved, with the parsed mail and the exact bytes for original.eml
  expect(intakeMail.mock.invocationCallOrder[0]).toBeLessThan(client.messageMove.mock.invocationCallOrder[0]);
  const [parsed, source] = intakeMail.mock.calls[0];
  expect(parsed).toMatchObject({ messageId: '<mail-7@police.example>', fromEmail: 'officer7@police.example' });
  expect(source).toEqual(await rawMail(7));
  // Every lock released
  expect(held()).toBe(0);
});

it('does not hold the folder while a mail is screened and its files stored', async () => {
  const { inbox, held } = fakeClient([7]);
  let heldDuringIntake = -1;
  intakeMail.mockImplementation(async () => {
    heldDuringIntake = held();
    return { id: 'x', isNew: true, complete: true };
  });

  await takeNewMail(inbox, 'INBOX', 'LEA desk');

  expect(heldDuringIntake).toBe(0);
});

it('moves a mail saved before (only new ones are counted)', async () => {
  const { client, inbox } = fakeClient([7]);
  intakeMail.mockResolvedValue({ id: 'old', isNew: false, complete: true });

  await expect(takeNewMail(inbox, 'INBOX', 'LEA desk')).resolves.toEqual([]);
  expect(client.messageMove).toHaveBeenCalledWith('7', 'LEA desk', { uid: true });
});

it('leaves a mail in the folder while a file is still waiting to be stored', async () => {
  const { client, inbox } = fakeClient([7, 8]);
  intakeMail
    .mockResolvedValueOnce({ id: 'id-7', isNew: true, complete: false })
    .mockResolvedValueOnce({ id: 'id-8', isNew: true, complete: true });

  await expect(takeNewMail(inbox, 'INBOX', 'LEA desk')).resolves.toEqual(['id-7', 'id-8']);
  expect(client.messageMove.mock.calls).toEqual([['8', 'LEA desk', { uid: true }]]);
});

it('leaves a mail in the folder when saving it fails, and carries on with the rest', async () => {
  const { client, inbox, held } = fakeClient([7, 8]);
  intakeMail.mockRejectedValueOnce(new Error('database down')).mockResolvedValueOnce({ id: 'id-8', isNew: true, complete: true });

  await expect(takeNewMail(inbox, 'INBOX', 'LEA desk')).resolves.toEqual(['id-8']);
  expect(client.messageMove.mock.calls).toEqual([['8', 'LEA desk', { uid: true }]]);
  expect(held()).toBe(0);
});

it('takes at most MAX_MAILS_PER_SCAN mails per scan', async () => {
  const uids = Array.from({ length: MAX_MAILS_PER_SCAN + 5 }, (_, i) => i + 1);
  const { client, inbox } = fakeClient(uids);

  await takeNewMail(inbox, 'INBOX', 'LEA desk');

  expect(client.fetchOne).toHaveBeenCalledTimes(MAX_MAILS_PER_SCAN);
});

it('does nothing when the folder is empty', async () => {
  const { client, inbox, held } = fakeClient(false);

  await expect(takeNewMail(inbox, 'INBOX', 'LEA desk')).resolves.toEqual([]);
  expect(client.fetchOne).not.toHaveBeenCalled();
  expect(held()).toBe(0);
});
