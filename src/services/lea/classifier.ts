import type { LeaNoReplyReason } from '@prisma/client';
import { env } from '../../config/env';
import { ClaudeLeaMailClassifier } from './claudeClassifier';

/**
 * The LEA mail screen: decides whether a mail that arrived in the LEA mailbox needs a reply from
 * the LEA desk (a genuine request from an authority) and, when it does not, why (spam, a forged
 * mail, not from an authority...). Every mail is listed on the desk with the answer.
 * LEA_CLASSIFIER picks the classifier.
 *
 * To plug in another model:
 *   1. Write a class that implements LeaMailClassifier: classify() returns { replyNeeded, ... }.
 *      A model the bank serves over HTTP (e.g. from eyoris-models) can be called with fetch.
 *   2. Add it to CLASSIFIERS below under a short name.
 *   3. Set LEA_CLASSIFIER=<that name> in .env and restart.
 *
 * classify() should throw when it cannot answer (service down, no credentials, model declined).
 * The mail is then shown as "Not checked" and tried again later, so an outage never marks a real
 * request as "no reply". Each answer and each failure is recorded in lea_audit_events.
 */

export interface LeaMailToClassify {
  fromName: string;
  fromEmail: string;
  /** Reply-To address when the mail has one; a Reply-To that differs from the sender is a sign of forgery */
  replyTo: string | null;
  to: string;
  cc: string | null;
  subject: string;
  body: string;
  attachmentNames: string[];
  receivedAt: Date;
}

export interface LeaMailVerdict {
  /** true: a request the desk must answer. false: no reply needed. */
  replyNeeded: boolean;
  /** Why no reply is needed; only when replyNeeded is false */
  noReplyReason?: LeaNoReplyReason;
  /** Short reason, stored with the mail */
  reason?: string;
  /** Who answered, when more precise than the classifier's name (e.g. a fallback model) */
  by?: string;
}

export interface LeaMailClassifier {
  /** Recorded with each answer, e.g. "claude:claude-opus-5-5" */
  readonly name: string;
  classify(mail: LeaMailToClassify): Promise<LeaMailVerdict>;
}

/** Marks every mail as needing a reply: for running without screening */
export const replyToAllClassifier: LeaMailClassifier = {
  name: 'none',
  classify: async () => ({ replyNeeded: true, reason: 'No screening (LEA_CLASSIFIER=none)' }),
};

const CLASSIFIERS: Record<string, () => LeaMailClassifier> = {
  claude: () => new ClaudeLeaMailClassifier(env.LEA_CLASSIFIER_MODEL),
  none: () => replyToAllClassifier,
};

let current: LeaMailClassifier | null = null;

/** The classifier named by LEA_CLASSIFIER; throws on an unknown name */
export function getLeaMailClassifier(): LeaMailClassifier {
  if (!current) {
    const make = CLASSIFIERS[env.LEA_CLASSIFIER];
    if (!make) {
      throw new Error(`Unknown LEA_CLASSIFIER "${env.LEA_CLASSIFIER}". Known: ${Object.keys(CLASSIFIERS).join(', ')}`);
    }
    current = make();
  }
  return current;
}
