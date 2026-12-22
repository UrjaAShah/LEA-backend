// env.ts loads dotenv via `import 'dotenv/config'` and validates process.env
import { env } from './config/env';
import logger from './config/logger';
import { createApp } from './server';
import { getBankConfig } from './config/bankConfig';
import { startLeaInbox, stopLeaInbox } from './services/lea/leaInbox.service';

const PORT = parseInt(env.PORT, 10);

async function main() {
  // Fail fast on a missing or invalid bank.config.json
  getBankConfig();

  const app = createApp();

  const server = app.listen(PORT, () => {
    logger.info(`[lea-backend] API running on port ${PORT}`);
    logger.info(`[lea-backend] Health: http://localhost:${PORT}/api/health`);
  });

  // LEA mailbox reader (no-op unless LEA_INBOX_ENABLED=true).
  startLeaInbox();

  const shutdown = (signal: string) => {
    logger.info(`[lea-backend] ${signal} received — shutting down gracefully`);
    void stopLeaInbox();
    server.close(() => {
      logger.info('[lea-backend] HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[lea-backend] Fatal startup error:', err);
  process.exit(1);
});
