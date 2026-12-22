// Test LEA mails for seeding the test mailbox. All people and sender addresses are made up;
// every sender address ends in .example so no mail can pass for real police mail.
// Customers and account numbers come from the eyoris-database seed.

export const SEED_HEADER = 'X-Eyoris-Test';
export const SEED_HEADER_VALUE = 'lea-seed';

export interface TestMail {
  no: number;
  slug: string;
  date: Date;
  from: { name: string; address: string };
  subject: string;
  text: string;
  html?: string;
  messageId: string;
  inReplyTo?: string;
}

const IST_OFFSET_MS = 330 * 60_000;

function istAt(now: Date, daysAgo: number, hour: number, minute: number): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysAgo, hour, minute) - IST_OFFSET_MS);
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

function fmt(d: Date): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${ist.getUTCFullYear()}`;
}

function quote(text: string): string {
  return text.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
}

const DESHMUKH = { name: 'Insp. R. Deshmukh, Cyber Police Station Mumbai', address: 'insp.deshmukh@cyberpolice-mumbai.example' };
const TIWARI = { name: 'Manish Tiwari, Assistant Director, ED', address: 'ad.manish.tiwari@ed-mumbai.example' };

export function buildTestMails(now: Date, runId: string): TestMail[] {
  const id = (no: number) => `<lea-${String(no).padStart(2, '0')}.${runId}@lea-seed.eyoris.example>`;
  const mails: TestMail[] = [];

  // 1. Standard data request with a reply-by date
  const d1 = istAt(now, 7, 11, 20);
  const text1 = `To,
The Nodal Officer,
Eyoris Bank

Sub: Notice under Section 94 of the Bharatiya Nagarik Suraksha Sanhita, 2023 - production of documents
Ref: FIR No. 214/2026 dated ${fmt(addDays(d1, -8))}, Cyber Police Station, Mumbai, u/s 318(4), 319(2) BNS r/w 66D IT Act

Sir/Madam,

The above case is under investigation by this office. During investigation it has been revealed that the following account maintained with your bank has received proceeds of the offence:

  Account holder : Ramesh Babu Enterprises
  Account number : ACC-2024-00143

You are requested to furnish the following on or before ${fmt(addDays(d1, 5))}:

  1. Account opening form and KYC documents (with photographs)
  2. Statement of account from 01-04-2026 to 30-11-2026 in Excel format
  3. Mobile number and e-mail ID registered for internet / mobile banking
  4. IP addresses used for internet banking logins during the above period
  5. Details of debit cards linked to the account and ATM withdrawals

The information may be sent by e-mail to this address.

Inspector R. Deshmukh
Investigating Officer
Cyber Police Station, Mumbai
Email: ${DESHMUKH.address}`;
  mails.push({
    no: 1, slug: 'mumbai-bnss94-statement-kyc', date: d1, from: DESHMUKH, messageId: id(1),
    subject: 'Notice u/s 94 BNSS - FIR No. 214/2026 - Statement & KYC of A/c ACC-2024-00143',
    text: text1,
  });

  // 2. Cyber-fraud hold with amount, UTR and victim details
  const d2 = istAt(now, 6, 16, 45);
  mails.push({
    no: 2, slug: 'delhi-ncrp-hold-62500', date: d2, messageId: id(2),
    from: { name: 'SI Kavita Rawat, Cyber Cell New Delhi', address: 'si.kavita.rawat@cybercell-delhi.example' },
    subject: 'URGENT: Hold Rs. 62,500 on A/c SB-2023-04892 - NCRP Ack No. 33212260045671',
    text: `To,
The Nodal Officer,
Eyoris Bank

Sub: Request for immediate hold of fraud amount - NCRP Acknowledgement No. 33212260045671

Sir/Madam,

A complaint has been received on the National Cybercrime Reporting Portal from Shri Harish Chandra Joshi, who was cheated by a caller posing as a courier company executive.

The victim transferred Rs. 62,500 through UPI on ${fmt(addDays(d2, -1))} at 14:12 hrs from his account with another bank (A/c ending 3307). The amount was credited to the following account with your bank:

  Beneficiary    : Deepika Nair
  Account number : SB-2023-04892
  UTR number     : 634512987654
  Amount         : Rs. 62,500

You are requested to:

  1. Immediately place a hold / lien of Rs. 62,500 on the above account
  2. Share the account holder's KYC details and present balance
  3. Share the onward transfer trail of the amount (layer-wise), if already moved

This is time sensitive. Please reply within 24 hours.

SI Kavita Rawat
Cyber Cell, New Delhi
Email: si.kavita.rawat@cybercell-delhi.example`,
  });

  // 3. Freeze order on a customer already confirmed as a mule
  const d3 = istAt(now, 5, 10, 10);
  mails.push({
    no: 3, slug: 'mumbai-bnss106-debit-freeze', date: d3, messageId: id(3),
    from: { name: 'Insp. Anil Pawar, Mumbai Police', address: 'insp.anil.pawar@mumbaipolice.example' },
    subject: 'Debit freeze u/s 106 BNSS - A/c ACC-2021-11203 - C.R. No. 512/2026',
    text: `To,
The Branch Manager / Nodal Officer,
Eyoris Bank, Mumbai

Sub: Debit freeze of account under Section 106 of the Bharatiya Nagarik Suraksha Sanhita, 2023
Ref: C.R. No. 512/2026, Mumbai Police

Sir/Madam,

In the above case of online investment fraud, it has been found that the following account was used to receive money from 6 victims between ${fmt(addDays(d3, -20))} and ${fmt(addDays(d3, -8))}, totalling Rs. 4,85,000:

  Account holder : Suresh Chand Agarwal
  Account number : ACC-2021-11203

In exercise of the powers under Section 106 BNSS, you are directed to impose a DEBIT FREEZE on the above account with immediate effect. The account shall remain frozen until further orders from this office or the competent court.

Kindly confirm compliance and furnish:

  1. Balance in the account at the time of freeze
  2. Statement of account from 01-10-2026 till date
  3. KYC documents of the account holder

Inspector Anil Pawar
Mumbai Police
Email: insp.anil.pawar@mumbaipolice.example`,
  });

  // 4. Agency other than police; several accounts of one customer; appearance date
  const d4 = istAt(now, 5, 15, 30);
  mails.push({
    no: 4, slug: 'ed-pmla50-summons-vikash-mehta', date: d4, from: TIWARI, messageId: id(4),
    subject: 'Summons u/s 50 PMLA, 2002 - ECIR/MBZO-II/34/2026 - Records of Vikash Mehta',
    text: `To,
The Principal Officer,
Eyoris Bank

Sub: Summons under Section 50 of the Prevention of Money Laundering Act, 2002
Ref: ECIR/MBZO-II/34/2026

Whereas an investigation under the Prevention of Money Laundering Act, 2002 is being conducted in the above matter, you are hereby summoned to appear through an authorised officer before the undersigned on ${fmt(addDays(d4, 10))} at 11:00 hrs at the Directorate of Enforcement, Mumbai Zonal Office-II, and to produce the following records relating to Shri Vikash Mehta:

  1. KYC and account opening documents for:
       - Savings account HNI-SA-004
       - Fixed deposit HNI-FD-004
       - Credit card account HNI-CC-004
  2. Statements of the above accounts from 01-04-2024 till date
  3. FD opening / renewal advices and the source of funds for the FD
  4. Credit card statements and repayment details

The records may also be submitted in soft copy (Excel / PDF) to this e-mail ID before the date of appearance. Failure to comply attracts penal provisions under Section 63 of the PMLA.

Manish Tiwari
Assistant Director
Directorate of Enforcement, Mumbai Zonal Office-II
Email: ${TIWARI.address}`,
  });

  // 5. Mail in Hindi
  const d5 = istAt(now, 4, 12, 5);
  mails.push({
    no: 5, slug: 'jaipur-hindi-bnss94-trust', date: d5, messageId: id(5),
    from: { name: 'ओम प्रकाश मीणा, थानाधिकारी, जयपुर पुलिस', address: 'sho.opmeena@jaipurpolice.example' },
    subject: 'धारा 94 बीएनएसएस के अंतर्गत नोटिस - खाता संख्या TRUST-CA-006 (सेवा भारती ट्रस्ट)',
    text: `सेवा में,
शाखा प्रबंधक / नोडल अधिकारी,
Eyoris Bank, जयपुर

विषय: भारतीय नागरिक सुरक्षा संहिता, 2023 की धारा 94 के अंतर्गत दस्तावेज़ प्रस्तुत करने हेतु नोटिस
संदर्भ: एफआईआर संख्या 377/2026, पुलिस थाना, जयपुर

महोदय/महोदया,

उपरोक्त प्रकरण में अनुसंधान जारी है। अनुसंधान के दौरान ज्ञात हुआ है कि निम्नलिखित खाते में संदिग्ध लेन-देन हुए हैं:

  खाताधारक   : सेवा भारती ट्रस्ट
  खाता संख्या : TRUST-CA-006

अतः निवेदन है कि दिनांक ${fmt(addDays(d5, 7))} तक निम्नलिखित जानकारी उपलब्ध कराएँ:

  1. खाता खोलने का फॉर्म एवं केवाईसी दस्तावेज़
  2. ट्रस्ट के सभी ट्रस्टियों एवं अधिकृत हस्ताक्षरकर्ताओं का विवरण
  3. दिनांक 01-01-2026 से आज तक का खाता विवरण (एक्सेल प्रारूप में)
  4. खाते से जुड़े मोबाइल नंबर एवं ईमेल

ओम प्रकाश मीणा
निरीक्षक / थानाधिकारी
पुलिस थाना, जयपुर
ईमेल: sho.opmeena@jaipurpolice.example`,
  });

  // 6. Table of 3 accounts, one of them not with this bank
  const d6 = istAt(now, 3, 11, 0);
  const rows = [
    ['1', 'STU-SA-007', 'Arjun Kapoor', '1,20,000', fmt(addDays(d6, -12))],
    ['2', 'MIN-SA-008', 'Riya Sharma', '45,000', fmt(addDays(d6, -11))],
    ['3', '50100488712345', 'Rakesh Kumar Yadav', '2,10,000', fmt(addDays(d6, -10))],
  ];
  const head = ['Sr.', 'Account number', 'Account holder', 'Amount (Rs.)', 'Date of credit'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => '  ' + cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const intro6 = `In connection with the above FIR registered u/s 318(4), 61(2) BNS and 66C, 66D IT Act (part-time job / task fraud), the following accounts have been found in the money trail.`;
  const ask6 = `Kindly provide, for each account, the KYC documents, statement of account from 01-09-2026 till date and the present balance, on or before ${fmt(addDays(d6, 7))}.`;
  const sig6 = `SI Neha Kulkarni
Cyber Police Station, Pune
Email: si.neha.kulkarni@cyberpolice-pune.example`;
  mails.push({
    no: 6, slug: 'pune-three-accounts-table', date: d6, messageId: id(6),
    from: { name: 'SI Neha Kulkarni, Cyber Police Station Pune', address: 'si.neha.kulkarni@cyberpolice-pune.example' },
    subject: 'Request for details of 3 accounts - FIR No. 88/2026, Cyber PS Pune',
    text: `To,
The Nodal Officer,
Eyoris Bank

Sub: Details of accounts - FIR No. 88/2026, Cyber Police Station, Pune

Sir/Madam,

${intro6}

${line(head)}
${rows.map(line).join('\n')}

${ask6}

${sig6}`,
    html: `<p>To,<br>The Nodal Officer,<br>Eyoris Bank</p>
<p><b>Sub: Details of accounts - FIR No. 88/2026, Cyber Police Station, Pune</b></p>
<p>Sir/Madam,</p>
<p>${intro6}</p>
<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse">
<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
<tbody>
${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('\n')}
</tbody>
</table>
<p>${ask6}</p>
<p>${sig6.replace(/\n/g, '<br>')}</p>`,
  });

  // 7. No account number, only a name and a mobile number
  const d7 = istAt(now, 3, 17, 20);
  mails.push({
    no: 7, slug: 'gurugram-name-mobile-only', date: d7, messageId: id(7),
    from: { name: 'HC Sandeep Yadav, Cyber Cell Gurugram', address: 'hc.sandeep.yadav@cybercell-gurugram.example' },
    subject: 'Request for account details - Fatima Al-Rashid (Mobile +971 XXXXXX7890)',
    text: `To,
The Nodal Officer,
Eyoris Bank

Sub: Request for details of accounts held by a suspect - Complaint No. 1290/2026, Cyber Cell, Gurugram

Sir/Madam,

During enquiry into the above complaint, the suspect has been identified as:

  Name   : Fatima Al-Rashid
  Mobile : +971 XXXXXX7890 (UAE number)

The suspect is believed to be a non-resident Indian account holder with your bank. The account number is not available with this office.

Kindly search your records using the above name and mobile number and provide, on or before ${fmt(addDays(d7, 7))}:

  1. Details of all accounts held by or linked to the suspect
  2. KYC documents
  3. Statements of account for the last 6 months

HC Sandeep Yadav
for SHO, Cyber Cell, Gurugram
Email: hc.sandeep.yadav@cybercell-gurugram.example`,
  });

  // 8. Asks for something other than a statement
  const d8 = istAt(now, 2, 13, 40);
  mails.push({
    no: 8, slug: 'mumbai-atm-cctv', date: d8, messageId: id(8),
    from: { name: 'Insp. Rakesh Verma, Mumbai Police', address: 'insp.rakesh.verma@mumbaipolice.example' },
    subject: 'ATM CCTV footage and withdrawal details - A/c ACC-2021-11203 - C.R. No. 530/2026',
    text: `To,
The Nodal Officer,
Eyoris Bank

Sub: Preservation and production of ATM CCTV footage - C.R. No. 530/2026, Mumbai Police

Sir/Madam,

Cash withdrawals were made from account ACC-2021-11203 (Suresh Chand Agarwal) using the linked debit card at ATMs between ${fmt(addDays(d8, -13))} and ${fmt(addDays(d8, -11))}.

Kindly furnish within 3 days:

  1. ATM ID, location, date and time of each cash withdrawal in the above period
  2. CCTV footage of the ATM for 15 minutes before and after each withdrawal
  3. Details of the debit card used and the date it was issued / dispatched

Please preserve the CCTV footage immediately, as it is overwritten after a few days.

Inspector Rakesh Verma
Mumbai Police
Email: insp.rakesh.verma@mumbaipolice.example`,
  });

  // 9. An order that undoes a freeze
  const d9 = istAt(now, 1, 10, 30);
  mails.push({
    no: 9, slug: 'ed-lift-freeze-hni-sa-004', date: d9, from: TIWARI, messageId: id(9),
    subject: 'Lifting of debit freeze - A/c HNI-SA-004 (Vikash Mehta) - ECIR/MBZO-II/34/2026',
    text: `To,
The Principal Officer,
Eyoris Bank

Sub: Revocation of freezing order - Savings account HNI-SA-004
Ref: ECIR/MBZO-II/34/2026; this office's freezing order u/s 17(1A) PMLA dated ${fmt(addDays(d9, -9))}

Sir/Madam,

Please refer to this office's freezing order cited above, directing a debit freeze on savings account HNI-SA-004 held by Shri Vikash Mehta.

Based on the investigation so far, the freezing order in respect of savings account HNI-SA-004 is hereby revoked with immediate effect, and normal operations may be permitted. The other directions in this office's summons dated ${fmt(d4)} continue to apply.

Kindly confirm compliance.

Manish Tiwari
Assistant Director
Directorate of Enforcement, Mumbai Zonal Office-II
Email: ${TIWARI.address}`,
  });

  // 10. Reminder in the same thread as #1
  const d10 = istAt(now, 1, 16, 15);
  mails.push({
    no: 10, slug: 'mumbai-reminder-thread', date: d10, from: DESHMUKH, messageId: id(10), inReplyTo: id(1),
    subject: `Re: ${mails[0].subject}`,
    text: `Sir/Madam,

REMINDER: No reply has been received to this office's notice dated ${fmt(d1)} (below), for which the due date was ${fmt(addDays(d1, 5))}.

You are requested to furnish the information within 2 days, failing which action as per law may be initiated.

Inspector R. Deshmukh
Investigating Officer
Cyber Police Station, Mumbai

On ${fmt(d1)}, ${DESHMUKH.name} <${DESHMUKH.address}> wrote:
${quote(text1)}`,
  });

  // 11. An authority that is not police
  const d11 = istAt(now, 0, 10, 5);
  mails.push({
    no: 11, slug: 'income-tax-information', date: d11, messageId: id(11),
    from: { name: 'Income Tax Officer, Ward 3(1), New Delhi', address: 'ito.ward31@incometax-delhi.example' },
    subject: 'Notice calling for information - A/c SB-2023-04892',
    text: `To,
The Branch Manager,
Eyoris Bank, New Delhi

Sub: Calling for information under the provisions of the Income-tax Act

Sir/Madam,

In connection with proceedings in the case of Ms. Deepika Nair for Assessment Year 2026-27, you are requested to furnish the following in respect of account SB-2023-04892 on or before ${fmt(addDays(d11, 10))}:

  1. Statement of account from 01-04-2025 to 31-03-2026
  2. Details of cash deposits aggregating Rs. 50,000 or more in the above period
  3. Details of fixed deposits held, with interest credited

Alok Srivastava
Income Tax Officer, Ward 3(1), New Delhi
Email: ito.ward31@incometax-delhi.example

This is a system generated communication.`,
  });

  // 12. Not an LEA mail at all
  const d12 = istAt(now, 0, 11, 40);
  mails.push({
    no: 12, slug: 'newsletter-webinar', date: d12, messageId: id(12),
    from: { name: 'AML News Events', address: 'events@amlnews.example' },
    subject: 'Webinar: AML trends for 2027 - register now',
    text: `AML trends for 2027 - free webinar

Join compliance leaders for a 60-minute session on mule account detection, real-time fraud holds and what regulators will expect next year.

Register: https://amlnews.example/webinar-2027

You are receiving this because you subscribed to AML News. Unsubscribe: https://amlnews.example/unsubscribe`,
    html: `<h2>AML trends for 2027 - free webinar</h2>
<p>Join compliance leaders for a 60-minute session on mule account detection, real-time fraud holds and what regulators will expect next year.</p>
<p><a href="https://amlnews.example/webinar-2027">Register now</a></p>
<p style="font-size:11px;color:#888">You are receiving this because you subscribed to AML News. <a href="https://amlnews.example/unsubscribe">Unsubscribe</a></p>`,
  });

  // Mails dated today must not be later than now; keep their order.
  mails.forEach((m, i) => {
    const latest = now.getTime() - (mails.length - i) * 60_000;
    if (m.date.getTime() > latest) m.date = new Date(latest);
  });

  return mails;
}
