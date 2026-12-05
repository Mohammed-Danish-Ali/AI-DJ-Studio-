import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { UserProfile, UserRole } from '../../shared/types';
import type { StudioDatabase } from '../db/database';

const RUNTIME_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function getJwtSecret(): string {
  return process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16
    ? process.env.JWT_SECRET.trim()
    : RUNTIME_FALLBACK_SECRET;
}

export const ACCESS_TOKEN_TTL_SECONDS = 45 * 60; // 45 minutes (<= 1 hour per Section 10.1)
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface JwtClaims {
  sub: string;
  email: string;
  displayName: string;
  role: UserRole;
  iat?: number;
  exp?: number;
}

export interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

export const ROLE_RANK: Record<UserRole, number> = {
  listener: 1,
  co_dj: 2,
  host: 3,
  admin: 4,
};

export function signAccessToken(user: UserProfile): string {
  const payload: JwtClaims = {
    sub: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
  };
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    issuer: 'ai-dj-studio',
  });
}

export function verifyAccessToken(token: string): JwtClaims | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret(), {
      issuer: 'ai-dj-studio',
    }) as JwtClaims;
    if (!decoded || !decoded.sub || !decoded.role) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function issueTokenPair(
  db: StudioDatabase,
  user: UserProfile
): { accessToken: string; refreshToken: string; expiresInSeconds: number } {
  const accessToken = signAccessToken(user);
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  db.saveRefreshToken(tokenHash, user.id, Date.now() + REFRESH_TOKEN_TTL_MS);

  return {
    accessToken,
    refreshToken,
    expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
  };
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function sanitizeTextInput(raw: unknown, maxLen = 400): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function isSafeAssetUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function createAuthMiddleware(db: StudioDatabase) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required. Missing Bearer token.' });
      return;
    }
    const token = authHeader.slice(7).trim();
    const claims = verifyAccessToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired access token.' });
      return;
    }
    const user = db.getUserById(claims.sub);
    if (!user) {
      res.status(401).json({ error: 'User account no longer exists.' });
      return;
    }
    req.user = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
    };
    next();
  };
}

/**
 * Enforces four-tier RBAC server-side across HTTP endpoints (Section 10.1).
 */
export function requireRoles(allowedRoles: UserRole[]) {
  const allowed = new Set<UserRole>(allowedRoles);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!allowed.has(req.user.role)) {
      res.status(403).json({
        error: `Forbidden: role '${req.user.role}' is not authorized for this action. Required: ${allowedRoles.join(' | ')}.`,
      });
      return;
    }
    next();
  };
}
