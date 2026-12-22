import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import ms from 'ms';
import { env } from '../config/env';
import { db } from '../config/database';
import type { LoginRequest, LoginResponse, TokenPayload } from '../types/api';

// Refresh tokens are persisted as SHA-256(token), never plaintext.
const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

export async function login(req: LoginRequest): Promise<LoginResponse> {
  // Same generic message + code for "no user", "wrong password", and "deactivated" so we don't leak which emails exist.
  const invalidCreds = () => Object.assign(new Error('Invalid email or password'), { status: 401, code: 'INVALID_CREDENTIALS' });

  const user = await db.user.findUnique({ where: { email: req.email } });
  if (!user || !user.isActive) throw invalidCreds();

  const valid = await bcrypt.compare(req.password, user.passwordHash);
  if (!valid) throw invalidCreds();

  const payload: Omit<TokenPayload, 'iat' | 'exp'> = {
    userId: user.id,
    role: user.role,
    branchCode: user.branchCode ?? '',
    name: user.name,
  };

  const accessToken = jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
  const refreshToken = jwt.sign({ userId: user.id }, env.JWT_SECRET, { expiresIn: env.JWT_REFRESH_EXPIRES_IN });

  // Expiry lives in the JWT's exp claim and is enforced by jwt.verify in refresh().
  // The DB row is purely a revocation lookup — "is this token still issued?".
  // At each login, prune this user's rows older than the refresh-TTL window
  // so the table stays bounded by "active sessions" rather than "lifetime logins".
  const staleCutoff = new Date(Date.now() - ms(env.JWT_REFRESH_EXPIRES_IN));
  await db.$transaction([
    db.refreshToken.deleteMany({ where: { userId: user.id, createdAt: { lt: staleCutoff } } }),
    db.refreshToken.create({ data: { tokenHash: hashToken(refreshToken), userId: user.id } }),
  ]);

  return {
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      branchCode: user.branchCode ?? '',
      branchName: user.branchName ?? '',
      circleCode: user.circleCode ?? '',
      email: user.email,
    },
  };
}

export async function logout(refreshToken: string): Promise<void> {
  // deleteMany so an unknown/already-revoked token is a no-op rather than an error.
  await db.refreshToken.deleteMany({ where: { tokenHash: hashToken(refreshToken) } });
}

export async function refresh(refreshToken: string): Promise<{ accessToken: string }> {
  // Verify signature + expiry on the JWT itself before trusting the DB row.
  try {
    jwt.verify(refreshToken, env.JWT_SECRET);
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      // Lazy cleanup of the row for this expired-but-signed token.
      await db.refreshToken.deleteMany({ where: { tokenHash: hashToken(refreshToken) } });
      throw Object.assign(new Error('Refresh token expired'), { status: 401, code: 'REFRESH_TOKEN_EXPIRED' });
    }
    // Bad signature / malformed: skip the DB lookup so an attacker can't probe
    // whether arbitrary forged tokens correspond to real rows via response timing.
    throw Object.assign(new Error('Invalid refresh token'), { status: 401, code: 'INVALID_REFRESH_TOKEN' });
  }

  // JWT verify above already enforced expiry. The DB lookup only checks revocation.
  const tokenHash = hashToken(refreshToken);
  const stored = await db.refreshToken.findUnique({ where: { tokenHash } });
  if (!stored) {
    throw Object.assign(new Error('Invalid refresh token'), { status: 401, code: 'INVALID_REFRESH_TOKEN' });
  }

  const user = await db.user.findUnique({ where: { id: stored.userId } });
  if (!user || !user.isActive) {
    // Same code as the no-row branch above so an attacker holding a leaked
    // token can't distinguish "user deleted/deactivated" from "token revoked".
    await db.refreshToken.deleteMany({ where: { tokenHash } });
    throw Object.assign(new Error('Invalid refresh token'), { status: 401, code: 'INVALID_REFRESH_TOKEN' });
  }

  const payload: Omit<TokenPayload, 'iat' | 'exp'> = {
    userId: user.id, role: user.role, branchCode: user.branchCode ?? '', name: user.name,
  };
  const accessToken = jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
  return { accessToken };
}
