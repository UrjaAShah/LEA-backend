// LEA desk domain types, shared shape with LEA-frontend's src/types/lea.ts

export type LeaNoReplyReason = 'SPAM' | 'SUSPECTED_FAKE' | 'NOT_FROM_AUTHORITY' | 'NO_ACTION_NEEDED' | 'OTHER';
export type LeaFileStatus = 'SAVED' | 'SKIPPED' | 'FAILED';
/** A stored file of a mail: SKIPPED when the mail was marked "no reply", FAILED while storing keeps failing */
export interface LeaMailFile { id: string; name: string; contentType: string; size: number; status: LeaFileStatus; }
/** A mail in the LEA desk list (every mail, spam included). replyNeeded null = not checked yet. */
export interface LeaMailSummary {
  id: string; fromName: string; fromEmail: string; subject: string; receivedAt: string;
  replyNeeded: boolean | null; noReplyReason: LeaNoReplyReason | null; attachmentCount: number;
}
/** One mail opened on the desk (opening it is recorded in the audit trail) */
export interface LeaMail extends LeaMailSummary {
  to: string; cc: string | null; body: string; classifierReason: string | null;
  /** The whole mail as received (original.eml) */
  original: LeaMailFile | null;
  attachments: LeaMailFile[];
}
export interface LeaInboxStatus { enabled: boolean; configured: boolean; connected: boolean; address: string | null; folder: string; processedLabel: string; lastCheckedAt: string | null; problem: string | null; }
export interface LeaStorageStatus { provider: 'FOLDER' | 'GDRIVE'; ready: boolean; problem: string | null; }
export interface LeaDeskStatus { canView: boolean; inbox?: LeaInboxStatus; storage?: LeaStorageStatus; classifier?: string; }
