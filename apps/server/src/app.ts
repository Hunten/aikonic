import { existsSync } from 'node:fs';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Db } from '@serial/core/db/client';
import type { Env } from '@serial/core/env';
import type { MediaKit } from '@serial/core/media/ffmpeg';
import type { CommandRunner } from '@serial/core/health/checks';
import type { Runner } from '@serial/core/runner/runner';
import { ADMIN_LIMITS, checkHost, checkMutation, isAdmin, isAuthenticated, openSiteSession, LoginLimiter, revokeAdminSessionsOnPasswordChange } from './http/auth';
import { HttpError, registerErrorHandler } from './http/errors';
import { registerAdminRoutes } from './http/routes/admin';
import { registerAuthRoutes } from './http/routes/auth';
import { registerEpisodeRoutes } from './http/routes/episodes';
import { registerLibraryRoutes } from './http/routes/library';
import { registerMediaRoutes } from './http/routes/media';
import { registerSurpriseRoutes } from './http/routes/surprise';
import type { LLMProvider } from '@serial/core/providers/types';
import { securityHeaders } from './http/headers';
import { SseHub } from './http/sse';

export type AppDeps = {
  env: Env;
  db: Db;
  runner: Runner;
  dataDir: string;
  /** Built SPA to serve (production). */
  webDist?: string | null;
  /** Files for a site session only, served at `/private/` (default: `<webDist>-private`, written by the web build). */
  webPrivate?: string | null;
  logger?: FastifyServerOptions['logger'];
  /** Injected command runner for health checks (tests). */
  healthRunner?: CommandRunner;
  limiter?: LoginLimiter;
  adminLimiter?: LoginLimiter;
  heartbeatMs?: number;
  /** ffmpeg for the episode card pictures (default: a real kit made on first use). */
  cardKit?: MediaKit;
  /** "Surprise me" model (tests inject a fake; default: `claude -p` when LLM_PROVIDER is claude-cli, else canned). */
  surpriseLlm?: LLMProvider | null;
};

/**
 * Routes reachable without a session, keyed on the route pattern the router actually matched (never on the raw
 * URL: the router percent-decodes, so `/%61pi/...` matches `/api/...`). Everything else is denied by default.
 * `/*` is the static SPA file route and `/` the SPA shell (both production only).
 */
export const PUBLIC_ROUTES = new Set(['/api/auth/login', '/api/auth/logout', '/api/healthz', '/robots.txt', '/*', '/']);

/**
 * Route patterns under this prefix need the admin session only (owner decision 2026-12-12: the admin area is
 * independent of the site login). The admin login is the one exception (own limiter). An admin session never opens
 * a non-admin route: those still need the site session.
 */
export const ADMIN_PREFIX = '/api/admin/';

/**
 * Built files only a signed-in visitor may download (REVIEW-PAGES item 2): the Monetising chunk (all its text) and
 * its images. They live outside the public static root (`dist-private/`, not `dist/`), so no spelling of a public
 * URL (case, encoding, `..`) can reach them; the route pattern `/private/*` is not public, so the default-deny hook
 * asks for the site session (the admin session does not open it).
 */
export const PRIVATE_PREFIX = '/private/';
export const ADMIN_LOGIN_ROUTE = '/api/admin/auth/login';

/** Cache-Control of a public static file (L4). `path` is the absolute file path. */
export function staticCacheControl(path: string): string {
  const p = path.replace(/\\/g, '/');
  if (/\.html?$/i.test(p)) return 'no-store';
  if (/\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/i.test(p)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=0';
}

export type RegisteredRoute = { method: string; url: string };

export async function buildApp(deps: AppDeps): Promise<{ app: FastifyInstance; hub: SseHub; routes: RegisteredRoute[] }> {
  const app = Fastify({
    logger: deps.logger ?? false,
    // cloudflared connects from 127.0.0.1; trusting more would take the client-controlled X-Forwarded-For.
    trustProxy: 'loopback',
    bodyLimit: 64 * 1024,
  });
  const hub = new SseHub();
  const limiter = deps.limiter ?? new LoginLimiter();
  const adminLimiter = deps.adminLimiter ?? new LoginLimiter(Date.now, ADMIN_LIMITS);
  revokeAdminSessionsOnPasswordChange(deps.env, deps.db);

  // Every route registered from here on (tests enumerate them, so new admin routes are covered automatically).
  const routes: RegisteredRoute[] = [];
  app.addHook('onRoute', (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) routes.push({ method: m, url: r.url ?? r.path });
  });

  // JSON parser that accepts an empty body (pause/resume/cancel/retry/logout/DELETE send none).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new HttpError(400, 'bad_json', 'Invalid JSON.'), undefined);
    }
  });

  await app.register(cookie, { secret: deps.env.SESSION_SECRET });
  registerErrorHandler(app);

  app.addHook('onSend', async (req, reply, payload) => {
    for (const [k, v] of Object.entries(securityHeaders(req.protocol === 'https'))) reply.header(k, v);
    return payload;
  });

  // Host allowlist (L5): first hook, so it runs for every request (matched routes, static files, the SPA shell and
  // fallback, healthz, 404s) before any route, session or file logic. A tunnel to another hostname, or a DNS-rebinding
  // page, gets 421 and nothing else.
  app.addHook('onRequest', async (req) => {
    checkHost(req, deps.env.ALLOWED_HOSTS);
  });

  // Deny by default: every matched route needs the mutation checks and a session unless its pattern is public.
  // Unmatched requests have no route pattern and go to the not-found handler (404 JSON or the SPA shell).
  app.addHook('onRequest', async (req, reply) => {
    const pattern = req.routeOptions.url;
    if (pattern === undefined) return;
    checkMutation(req);
    if (PUBLIC_ROUTES.has(pattern)) return;
    if (pattern.startsWith(ADMIN_PREFIX)) {
      if (pattern === ADMIN_LOGIN_ROUTE) return;
      if (!isAdmin(req, deps.db)) throw new HttpError(401, 'admin_required', 'Admin password required.');
      return;
    }
    if (!isAuthenticated(req, deps.db)) {
      if (deps.env.SITE_PASSWORD_REQUIRED) throw new HttpError(401, 'unauthorized', 'Sign-in required.');
      openSiteSession(deps.env, deps.db, req, reply);
    }
  });

  app.addHook('preClose', async () => hub.closeAll());

  app.get('/robots.txt', async (_req, reply) => reply.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.get('/api/healthz', async () => ({ ok: true }));

  registerAuthRoutes(app, { env: deps.env, db: deps.db, limiter, adminLimiter });
  registerEpisodeRoutes(app, { ...deps, hub });
  registerAdminRoutes(app, { ...deps, hub });
  registerMediaRoutes(app, deps);
  registerLibraryRoutes(app, deps);
  registerSurpriseRoutes(app, deps);

  const dist = deps.webDist && existsSync(join(deps.webDist, 'index.html')) ? deps.webDist : null;
  if (dist) {
    // Cache headers (L4): Vite's content-hashed files under /assets/ never change -> a year, immutable; HTML (the SPA
    // shell) is never stored; other public files (posters, fonts, favicon) keep their stable names -> revalidate.
    await app.register(fastifyStatic, {
      root: dist,
      prefix: '/',
      index: false,
      cacheControl: false,
      setHeaders: (res, path) => res.header('Cache-Control', staticCacheControl(path)),
    });
    // Not cached by shared caches (the tunnel edge): `private`; `no-cache` makes the browser revalidate, which goes
    // through the session check again (a 304 needs a session too).
    await app.register(fastifyStatic, {
      root: deps.webPrivate ?? `${dist}-private`,
      prefix: PRIVATE_PREFIX,
      index: false,
      list: false,
      decorateReply: false,
      cacheControl: false,
      setHeaders: (res) => res.header('Cache-Control', 'private, no-cache'),
    });
    // With `index: false` the static wildcard answers `/` (a directory) with 403; serve the SPA shell explicitly.
    // `cacheControl: false` keeps @fastify/send from overwriting no-store with its default max-age header.
    app.get('/', async (_req, reply) =>
      reply.header('Cache-Control', 'no-store').sendFile('index.html', { cacheControl: false }),
    );
  }
  app.setNotFoundHandler(async (req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (path.startsWith('/api/') || req.method !== 'GET') {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Not found.' } });
    }
    if (!dist) return reply.status(404).type('text/plain').send('The web UI is not built (pnpm build).');
    if (/\.[a-z0-9]+$/i.test(path)) {
      return reply.status(404).type('text/plain').send('Not found');
    }
    // `cacheControl: false`: otherwise @fastify/send overwrites no-store with `public, max-age=0` (L4).
    return reply.header('Cache-Control', 'no-store').sendFile('index.html', { cacheControl: false });
  });

  return { app, hub, routes };
}
