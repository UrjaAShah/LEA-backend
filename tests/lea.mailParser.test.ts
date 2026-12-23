// Raw e-mails (built the way a mail server would deliver them) turned into lea_mails fields.
import MailComposer from 'nodemailer/lib/mail-composer';
import { parseLeaMail } from '../src/services/lea/mailParser';

const build = (opts: ConstructorParameters<typeof MailComposer>[0]) => new MailComposer(opts).compile().build();

describe('parseLeaMail', () => {
  it('reads sender, recipient, subject, body, threading headers and attachments', async () => {
    const raw = await build({
      from: { name: 'SI Kavita Rawat, Cyber Cell New Delhi', address: 'si.kavita.rawat@cybercell-delhi.example' },
      to: 'test@eyoris.com',
      cc: 'sho.cp@delhipolice.example',
      replyTo: 'kavita.rawat@mail.example',
      subject: 'URGENT: Hold Rs. 62,500 on A/c SB-2023-04892',
      text: 'Please place a hold of Rs. 62,500.\n',
      html: '<p>Please place a hold of Rs. 62,500.</p><img src="cid:logo@x">',
      date: new Date('2026-12-11T11:15:00Z'),
      messageId: '<lea-02@test.example>',
      inReplyTo: '<lea-01@test.example>',
      references: ['<lea-00@test.example>', '<lea-01@test.example>'],
      attachments: [
        { filename: 'notice.pdf', content: Buffer.from('%PDF-1.4 test'), contentType: 'application/pdf' },
        { filename: 'logo.png', content: Buffer.from('png'), contentType: 'image/png', cid: 'logo@x' },
      ],
    });

    const mail = await parseLeaMail(raw);

    expect(mail).toMatchObject({
      messageId: '<lea-02@test.example>',
      references: ['<lea-00@test.example>', '<lea-01@test.example>'],
      fromName: 'SI Kavita Rawat, Cyber Cell New Delhi',
      fromEmail: 'si.kavita.rawat@cybercell-delhi.example',
      replyTo: 'kavita.rawat@mail.example',
      to: 'test@eyoris.com',
      cc: 'sho.cp@delhipolice.example',
      subject: 'URGENT: Hold Rs. 62,500 on A/c SB-2023-04892',
      body: 'Please place a hold of Rs. 62,500.',
    });
    expect(mail.bodyHtml).toContain('<p>Please place a hold of Rs. 62,500.</p>');
    expect(mail.receivedAt.toISOString()).toBe('2026-12-11T11:15:00.000Z');
    // The inline logo of the HTML body is not an attachment; the PDF comes with its bytes
    expect(mail.attachments).toEqual([
      { name: 'notice.pdf', contentType: 'application/pdf', size: 13, content: Buffer.from('%PDF-1.4 test') },
    ]);
  });

  it('keeps every header as received, in order, with folded lines unfolded', async () => {
    const raw = Buffer.from([
      'Received: from mx1.police.example by mx.google.com',
      'Received: from officer-pc by mx1.police.example',
      'From: Officer <officer@police.example>',
      'Subject: =?UTF-8?B?4KSo4KWL4KSf4KS/4KS4?=',
      'X-Case-Ref: FIR 214/2026',
      '  continued on a folded line',
      '',
      'body',
    ].join('\r\n'));

    const mail = await parseLeaMail(raw);

    expect(mail.headers).toEqual([
      { name: 'Received', value: 'from mx1.police.example by mx.google.com' },
      { name: 'Received', value: 'from officer-pc by mx1.police.example' },
      { name: 'From', value: 'Officer <officer@police.example>' },
      { name: 'Subject', value: '=?UTF-8?B?4KSo4KWL4KSf4KS/4KS4?=' },
      { name: 'X-Case-Ref', value: 'FIR 214/2026 continued on a folded line' },
    ]);
    // The decoded subject is in its own column
    expect(mail.subject).toBe('नोटिस');
    expect(mail.cc).toBeNull();
    expect(mail.replyTo).toBeNull();
    expect(mail.bodyHtml).toBeNull();
  });

  it('converts an HTML-only mail to plain text', async () => {
    const raw = await build({
      from: 'si.neha.kulkarni@cyberpolice-pune.example',
      to: 'test@eyoris.com',
      subject: 'Details of 3 accounts',
      html: '<p>Sir/Madam,</p><table><tr><th>Account number</th></tr><tr><td>STU-SA-007</td></tr></table>',
    });

    const mail = await parseLeaMail(raw);

    expect(mail.body).toContain('STU-SA-007');
    expect(mail.body).not.toMatch(/<\/?(p|td|table)>/);
    expect(mail.fromName).toBe('si.neha.kulkarni@cyberpolice-pune.example');
  });

  it('keeps Hindi text intact', async () => {
    const raw = await build({
      from: { name: 'ओम प्रकाश मीणा', address: 'sho.opmeena@jaipurpolice.example' },
      to: 'test@eyoris.com',
      subject: 'धारा 94 बीएनएसएस के अंतर्गत नोटिस',
      text: 'खाता संख्या : TRUST-CA-006',
    });

    const mail = await parseLeaMail(raw);

    expect(mail.fromName).toBe('ओम प्रकाश मीणा');
    expect(mail.subject).toBe('धारा 94 बीएनएसएस के अंतर्गत नोटिस');
    expect(mail.body).toBe('खाता संख्या : TRUST-CA-006');
  });

  it('gives a mail without Message-ID or Date a stable id and the arrival time', async () => {
    const raw = Buffer.from('From: someone@example.example\r\nSubject: hello\r\n\r\nbody\u0000text\r\n');
    const arrivedAt = new Date('2026-12-15T08:00:00Z');

    const first = await parseLeaMail(raw, arrivedAt);
    const second = await parseLeaMail(raw, arrivedAt);

    expect(first.messageId).toMatch(/^<sha256-[0-9a-f]{64}@lea\.eyoris\.missing>$/);
    expect(second.messageId).toBe(first.messageId);
    expect(first.receivedAt).toEqual(arrivedAt);
    expect(first.body).toBe('bodytext');
    expect(first.to).toBe('');
    expect(first.attachments).toEqual([]);
  });
});

describe('threads', () => {
  it('adds In-Reply-To to the references when the mail has no References header', async () => {
    const raw = Buffer.from([
      'From: SI X <x@police.example>', 'To: lea@bank.example', 'Subject: Re: Notice', 'Message-ID: <r1@police.example>',
      'In-Reply-To: <notice@police.example>', 'Date: Mon, 21 Dec 2026 10:00:00 +0530', '', 'Reminder.',
    ].join('\r\n'));
    const mail = await parseLeaMail(raw);
    expect(mail.references).toEqual(['<notice@police.example>']);
  });

  it('does not add In-Reply-To twice', async () => {
    const raw = Buffer.from([
      'From: SI X <x@police.example>', 'To: lea@bank.example', 'Subject: Re: Notice', 'Message-ID: <r2@police.example>',
      'References: <notice@police.example> <r1@police.example>', 'In-Reply-To: <r1@police.example>', 'Date: Mon, 21 Dec 2026 10:00:00 +0530', '', 'Second reminder.',
    ].join('\r\n'));
    const mail = await parseLeaMail(raw);
    expect(mail.references).toEqual(['<notice@police.example>', '<r1@police.example>']);
  });
});
