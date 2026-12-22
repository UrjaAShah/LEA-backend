import pino from 'pino';
import { env } from './env';
import { LOG_REDACT_PATHS } from '../utils/logRedaction';

const logger = pino({
  level: env.LOG_LEVEL,
  // Scrub bearer credentials (the staff JWT) before anything is written. Applied by the pino
  // instance at write time, so it covers pino-http request logs and every direct logger.* call,
  // including in the pino-pretty dev transport.
  redact: { paths: LOG_REDACT_PATHS, censor: '[REDACTED]' },
  transport: env.NODE_ENV === 'development'
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } }
    : undefined,
});

export default logger;
