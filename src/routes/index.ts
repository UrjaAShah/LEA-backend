import { Router } from 'express';
import { apiLimiter } from '../middleware/rateLimiter';
import authRouter from './auth.routes';
import leaRouter from './lea.routes';

const router = Router();

// Apply API rate limiter to all routes
router.use(apiLimiter);

// Health check (no auth, no rate limit override needed)
router.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'lea-backend', timestamp: new Date().toISOString() });
});

router.use('/auth', authRouter);
router.use('/lea', leaRouter);

export default router;
