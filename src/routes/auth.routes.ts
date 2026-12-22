import { Router, Request, Response } from 'express';
import { z } from 'zod';
import * as authService from '../services/auth.service';
import { authLimiter } from '../middleware/rateLimiter';
import { asyncHandler } from '../utils/asyncHandler';
import { success } from '../utils/apiResponse';

const router = Router();

const loginSchema = z.object({
  email: z.string().email('Invalid email format').max(255),
  password: z.string().min(1, 'password is required').max(128),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'refreshToken is required'),
});

const logoutSchema = z.object({
  refreshToken: z.string().nullish(),
});

router.post('/login', authLimiter, asyncHandler(async (req: Request, res: Response) => {
  const { email, password } = loginSchema.parse(req.body);
  const result = await authService.login({ email, password });
  res.json(success(result));
}));

router.post('/logout', asyncHandler(async (req: Request, res: Response) => {
  const parsed = logoutSchema.parse(req.body ?? {});
  if (parsed.refreshToken) await authService.logout(parsed.refreshToken);
  res.json(success({ message: 'Logged out' }));
}));

router.post('/refresh', asyncHandler(async (req: Request, res: Response) => {
  const parsed = refreshSchema.parse(req.body);
  const result = await authService.refresh(parsed.refreshToken);
  res.json(success(result));
}));

export default router;
