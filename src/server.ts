import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import logger from './config/logger';
import apiRouter from './routes/index';
import { errorHandler } from './middleware/errorHandler';

export function createApp() {
  const app = express();

  // Behind exactly one reverse proxy (nginx). Trust a single hop so req.ip
  // resolves to the client's real IP from X-Forwarded-For — not nginx's — which
  // both per-IP rate limiting and the IP recorded in the LEA audit trail
  // depend on. Use the precise hop count (1), NOT `true`: a
  // permissive `trust proxy` lets clients spoof X-Forwarded-For and trips
  // express-rate-limit's ERR_ERL_PERMISSIVE_TRUST_PROXY guard.
  app.set('trust proxy', 1);

  // Security headers
  app.use(helmet());

  // CORS — only allow configured origin
  app.use(cors({
    origin: env.CORS_ORIGIN,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }));

  // Request logging
  app.use(pinoHttp({ logger }));

  // Body parsing
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // All API routes
  app.use('/api', apiRouter);

  // 404
  app.use((_req, res) => {
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  // Global error handler (must be last)
  app.use(errorHandler);

  return app;
}
