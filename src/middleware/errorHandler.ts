import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import logger from '../config/logger';

const STATUS_TO_CODE: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
};

export function errorHandler(err: Error, req: Request, res: Response, _next: NextFunction) {
  logger.error({ err, method: req.method, url: req.originalUrl || req.url }, 'Unhandled error');

  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details: err.errors },
    });
  }

  // Prisma errors (added when Prisma is wired up)
  const prismaCode = (err as any).code;
  if (typeof prismaCode === 'string' && prismaCode.startsWith('P')) {
    if (prismaCode === 'P2025') {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Record not found' } });
    }
    if (prismaCode === 'P2002') {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'Record already exists' } });
    }
  }

  // Errors thrown by services with { status, code? } — e.g. auth failures
  const status = (err as any).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const code = (err as any).code ?? STATUS_TO_CODE[status] ?? 'ERROR';
    return res.status(status).json({
      success: false,
      error: { code, message: err.message || 'Request failed' },
    });
  }

  res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
}
