import { pipeline } from 'stream';
import { Router, Request, Response, NextFunction } from 'express';
import { authenticate } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { success, failure } from '../utils/apiResponse';
import { canViewLeaDesk } from '../config/bankConfig';
import { env } from '../config/env';
import logger from '../config/logger';
import { checkInbox, inboxStatus } from '../services/lea/leaInbox.service';
import { storageStatus } from '../services/lea/fileStore';
import { listMails, openMail, openMailFile, type Viewer } from '../services/lea/leaMail.service';
import { openReplyFile, prepareReply, replyReadiness, replyView } from '../services/lea/leaReply.service';
import type { LeaDeskStatus, LeaMail } from '../types/lea';

// LEA desk API, mounted at /api/lea. Who may use it is set in bank.config.json
// (leaDesk.visibleToRoles); /status tells the frontend whether to show the LEA tab at all.
//
//   GET  /status                      { canView } plus mailbox, file storage and classifier state
//   GET  /mails                       every mail, newest first, without bodies
//   GET  /mails/:id                   one mail with its body and files (recorded: MAIL_VIEWED)
//   GET  /mails/:id/files/:fileId     download a stored file (recorded: FILE_OPENED)
//   POST /mails/:id/reply             prepare (or prepare again) the draft reply: queries + Excel files
//   GET  /mails/:id/reply/files/:fileId  download a reply file (recorded: FILE_OPENED)
//   POST /inbox/check                 take new mail from the mailbox now

const router = Router();
router.use(authenticate);

router.get('/status', (req: Request, res: Response) => {
  if (!canViewLeaDesk(req.user!.role)) {
    return res.json(success<LeaDeskStatus>({ canView: false }));
  }
  res.json(success<LeaDeskStatus>({ canView: true, inbox: inboxStatus(), storage: storageStatus(), classifier: env.LEA_CLASSIFIER, reply: replyReadiness() }));
});

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!canViewLeaDesk(req.user!.role)) {
    return res.status(403).json(failure('FORBIDDEN', `Role '${req.user!.role}' cannot use the LEA desk`));
  }
  next();
});

const viewerOf = (req: Request): Viewer => ({ userId: req.user!.userId, name: req.user!.name, ip: req.ip ?? null });

/** attachment; filename="ascii fallback"; filename*=UTF-8''<the real name> */
const attachmentHeader = (name: string) =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

router.get('/mails', asyncHandler(async (_req: Request, res: Response) => {
  res.json(success(await listMails()));
}));

router.get('/mails/:id', asyncHandler(async (req: Request, res: Response) => {
  const mail = await openMail(req.params.id, viewerOf(req));
  res.json(success<LeaMail>({ ...mail, reply: await replyView(mail.id) }));
}));

router.get('/mails/:id/files/:fileId', asyncHandler(async (req: Request, res: Response) => {
  const file = await openMailFile(req.params.id, req.params.fileId, viewerOf(req));
  // Always a download, never shown in the browser (a received file may be HTML or a script)
  res.setHeader('Content-Type', /^[\w.+-]+\/[\w.+-]+$/.test(file.contentType) ? file.contentType : 'application/octet-stream');
  res.setHeader('Content-Disposition', attachmentHeader(file.fileName));
  res.setHeader('Cache-Control', 'no-store');
  pipeline(file.stream, res, (err) => {
    if (err) logger.warn({ fileId: req.params.fileId, reason: err.message }, '[lea] file download interrupted');
  });
}));

// Can take a minute or two: the model reads the mail, then writes and checks its queries
router.post('/mails/:id/reply', asyncHandler(async (req: Request, res: Response) => {
  res.json(success(await prepareReply(req.params.id, viewerOf(req))));
}));

router.get('/mails/:id/reply/files/:fileId', asyncHandler(async (req: Request, res: Response) => {
  const file = await openReplyFile(req.params.id, req.params.fileId, viewerOf(req));
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', attachmentHeader(file.fileName));
  res.setHeader('Cache-Control', 'no-store');
  pipeline(file.stream, res, (err) => {
    if (err) logger.warn({ fileId: req.params.fileId, reason: err.message }, '[lea] reply file download interrupted');
  });
}));

router.post('/inbox/check', asyncHandler(async (_req: Request, res: Response) => {
  const inbox = inboxStatus();
  if (!inbox.enabled || !inbox.configured) {
    return res.status(409).json(failure('LEA_INBOX_OFF', 'The LEA mailbox reader is not on: set LEA_INBOX_ENABLED=true and the LEA_IMAP_* settings, then restart'));
  }
  if (!inbox.connected) {
    return res.status(503).json(failure('LEA_INBOX_NOT_CONNECTED', inbox.problem ?? `Not connected to ${inbox.address} yet, try again in a moment`));
  }
  const taken = await checkInbox();
  res.json(success({ taken, inbox: inboxStatus(), mails: await listMails() }));
}));

export default router;
