import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Env } from '@serial/core/env';
import {
  ADMIN_SESSIONS_VALID_AFTER,
  clearAdminCookie,
  clearSessionCookie,
  isAdmin,
  isAuthenticated,
  passwordMatches,
  revokeSiteSession,
  siteSessionValue,
  setAdminCookie,
  setSessionCookie,
  type LoginLimiter,
} from '../auth';
import type { Db } from '@serial/core/db/client';
import { setSetting } from '@serial/core/db/repos/settings';
import { HttpError } from '../errors';

const LoginBody = z.object({ password: z.string().max(1000) });

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { env: Env; db: Db; limiter: LoginLimiter; adminLimiter: LoginLimiter },
): void {
  const { env, db, limiter, adminLimiter } = deps;

  app.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    const wait = limiter.blockedFor(ip);
    if (wait > 0) {
      throw new HttpError(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
        'Retry-After': String(wait),
      });
    }
    const parsed = LoginBody.safeParse(req.body);
    const password = parsed.success ? parsed.data.password : '';
    if (!passwordMatches(password, env.APP_PASSWORD)) {
      limiter.recordFailure(ip);
      req.log.warn({ ip }, 'failed login');
      throw new HttpError(401, 'invalid_password', 'Wrong password.');
    }
    limiter.recordSuccess(ip);
    setSessionCookie(env, db, req, reply);
    return reply.status(204).send();
  });

  app.post('/api/auth/logout', async (req, reply) => {
    // Ends only the caller's session (M2: one shared jury password, so revoking all would sign every juror out).
    // The value is stored as revoked, so a copied cookie stops working too. "Sign out all sessions" is on the admin
    // page only. Admin sessions are independent (owner decision 2026-12-12).
    const value = siteSessionValue(req, db);
    if (value) revokeSiteSession(db, value);
    clearSessionCookie(env, req, reply);
    return reply.status(204).send();
  });

  app.get('/api/auth/me', async (req) => {
    // The onRequest hook already rejected unauthenticated requests; keep the check explicit anyway.
    if (!isAuthenticated(req, db)) throw new HttpError(401, 'unauthorized', 'Sign-in required.');
    return env.SITE_PASSWORD_REQUIRED ? { ok: true } : { ok: true, open: true };
  });

  // ---------- admin (independent of the site session; the guard in app.ts enforces the admin session) ----------

  app.post('/api/admin/auth/login', async (req, reply) => {
    const ip = req.ip;
    const wait = adminLimiter.blockedFor(ip);
    if (wait > 0) {
      throw new HttpError(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
        'Retry-After': String(wait),
      });
    }
    const parsed = LoginBody.safeParse(req.body);
    const password = parsed.success ? parsed.data.password : '';
    if (!passwordMatches(password, env.ADMIN_PASSWORD)) {
      adminLimiter.recordFailure(ip);
      req.log.warn({ ip }, 'failed admin login');
      throw new HttpError(401, 'invalid_password', 'Wrong password.');
    }
    adminLimiter.recordSuccess(ip);
    setAdminCookie(env, db, req, reply);
    return reply.status(204).send();
  });

  app.post('/api/admin/auth/logout', async (req, reply) => {
    // Revokes admin sessions only; the site session stays.
    if (isAdmin(req, db)) setSetting(db, ADMIN_SESSIONS_VALID_AFTER, String(Date.now()));
    clearAdminCookie(env, req, reply);
    return reply.status(204).send();
  });

  app.get('/api/admin/auth/me', async (req) => {
    if (!isAdmin(req, db)) throw new HttpError(401, 'admin_required', 'Admin password required.');
    return { ok: true };
  });
}
