// LEA desk domain types, shared shape with LEA-frontend's src/types/lea.ts

export type LeaNoReplyReason = 'SPAM' | 'SUSPECTED_FAKE' | 'NOT_FROM_AUTHORITY' | 'NO_ACTION_NEEDED' | 'OTHER';
export type LeaFileStatus = 'SAVED' | 'SKIPPED' | 'FAILED';
export type LeaReplyStatus = 'DRAFT' | 'SENT' | 'FAILED';
/** A stored file of a mail: SKIPPED when the mail was marked "no reply", FAILED while storing keeps failing */
export interface LeaMailFile { id: string; name: string; contentType: string; size: number; status: LeaFileStatus; }
/** A mail in the LEA desk list (every mail, spam included). replyNeeded null = not checked yet. */
export interface LeaMailSummary {
  id: string; fromName: string; fromEmail: string; subject: string; receivedAt: string;
  replyNeeded: boolean | null; noReplyReason: LeaNoReplyReason | null; attachmentCount: number;
  /** The bank's reply, if one has been prepared */
  replyStatus: LeaReplyStatus | null;
  /** How many mails on the desk belong to this mail's thread (1 = only this one) */
  threadSize: number;
  /** A follow-up (reminder, reply) to an earlier mail on the desk */
  followUp: boolean;
}
/** Another mail of the same thread, as listed under an opened mail (no body: opening it is recorded) */
export interface LeaThreadMail {
  id: string; fromName: string; fromEmail: string; subject: string; receivedAt: string;
  replyNeeded: boolean | null; noReplyReason: LeaNoReplyReason | null; attachmentCount: number; replyStatus: LeaReplyStatus | null;
}
/** One query the model ran while preparing a reply: what it was for and how many rows came back (never the rows) */
export interface LeaReplyQuery { id: string; purpose: string; sql: string; rowCount: number | null; error: string | null; fileName: string | null; }
/** A draft (or sent) reply: the text and one Excel file per item asked for */
export interface LeaReply {
  id: string; status: LeaReplyStatus; fromEmail: string; to: string; cc: string | null; subject: string; body: string;
  theirReference: string | null; preparedBy: string | null; preparedAt: string | null; model: string | null;
  files: LeaMailFile[]; queries: LeaReplyQuery[];
  /** Earlier mails of the thread the agent read along with this one */
  earlierMails: { id: string; subject: string; receivedAt: string }[];
}
/** One mail opened on the desk (opening it is recorded in the audit trail) */
export interface LeaMail extends LeaMailSummary {
  to: string; cc: string | null; body: string; classifierReason: string | null;
  /** The whole mail as received (original.eml) */
  original: LeaMailFile | null;
  attachments: LeaMailFile[];
  reply: LeaReply | null;
  /** The other mails of its thread (earlier notice, reminders), oldest first */
  thread: LeaThreadMail[];
}
export interface LeaInboxStatus { enabled: boolean; configured: boolean; connected: boolean; address: string | null; folder: string; processedLabel: string; lastCheckedAt: string | null; problem: string | null; }
export interface LeaStorageStatus { provider: 'FOLDER' | 'GDRIVE'; ready: boolean; problem: string | null; }
/** Whether "Prepare reply" can work: bank data, model and file storage configured */
export interface LeaReplyReadiness { ready: boolean; problem: string | null; model: string; }
export interface LeaDeskStatus { canView: boolean; inbox?: LeaInboxStatus; storage?: LeaStorageStatus; classifier?: string; reply?: LeaReplyReadiness; }
