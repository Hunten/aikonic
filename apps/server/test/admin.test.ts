import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { insertEvent } from '@serial/core/db/repos/events';
import { loadEnv } from '@serial/core/env';
import { Runner } from '@serial/core/runner/runner';
import { createMockExecutor } from '@serial/core/providers/mock/executor';
import { buildApp } from '../src/app';
import { ADMIN_PASSWORD, adminLogin, harness, JSON_HEADERS, login, PASSWORD, sseClient, waitFor, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  h = await harness({}, { startRunner: false });
});
afterEach(async () => {
  await h.close();
});

const adminLoginReq = (password: string, cookie: string, extra: Record<string, string> = {}) =>
  h.app.inject({ method: 'POST', url: '/api/admin/auth/login', headers: { ...JSON_HEADERS, cookie, ...extra }, payload: { password } });

function cookieValue(setCookie: string, name: string): string {
  const m = new RegExp(`${name}=([^;]*)`).exec(setCookie);
  if (!m) throw new Error(`no ${name}`);
  return m[1]!;
}

describe('admin password', () => {
  it('every registered /api/admin/ route except the login refuses a site-only session with 401 admin_required', async () => {
    const site = await login(h.app);
    const adminRoutes = h.routes.filter((r) => r.url.startsWith('/api/admin/') && r.url !== '/api/admin/auth/login');
    // health, log, usage, events, runner pause/resume, auth logout/me (+ HEAD twins): new routes join automatically.
    expect(adminRoutes.length).toBeGreaterThanOrEqual(8);
    for (const r of adminRoutes) {
      const url = r.url.replace(/:[a-zA-Z]+/g, '00000000-0000-4000-8000-000000000000');
      const res = await h.app.inject({
        method: r.method as 'GET',
        url,
        headers: r.method === 'GET' || r.method === 'HEAD' ? { cookie: site } : { ...JSON_HEADERS, cookie: site },
      });
      expect(res.statusCode, `${r.method} ${url}`).toBe(401);
      if (r.method !== 'HEAD') expect(res.json().error.code, `${r.method} ${url}`).toBe('admin_required');
    }
    expect(h.runner.isPaused).toBe(false);
  });

  it('encoded and case variants of admin paths never return data with a site-only session', async () => {
    const site = await login(h.app);
    const variants = ['/%61pi', '/a%70i', '/%61%70%69', '/API', '/Api', '//api', '/api/', '/./api'];
    const tails = ['/admin/health', '/admin/log', '/admin/usage', '/admin/events?after=0', '/admin/auth/me', '/%61dmin/health', '/admin/%68ealth'];
    for (const v of variants) {
      for (const tail of tails) {
        for (const cookie of [site, undefined]) {
          const res = await h.app.inject({ method: 'GET', url: `${v}${tail}`, headers: cookie ? { cookie } : {} });
          expect([401, 404], `${v}${tail} -> ${res.statusCode}`).toContain(res.statusCode);
          expect(res.body).not.toMatch(/"checks"|"events"|"usage"|"ok":true/);
          expect(String(res.headers['content-type'] ?? '')).not.toMatch(/event-stream/);
        }
      }
      const post = await h.app.inject({ method: 'POST', url: `${v}/admin/runner/pause`, headers: { ...JSON_HEADERS, cookie: site } });
      expect([401, 404], `${v} POST -> ${post.statusCode}`).toContain(post.statusCode);
    }
    expect(h.runner.isPaused).toBe(false);
  });

  it('admin login sets ss_admin: signed, HttpOnly, SameSite=Strict, Path=/api/admin, 12 h; then admin routes work', async () => {
    const site = await login(h.app);
    const res = await adminLoginReq(ADMIN_PASSWORD, site);
    expect(res.statusCode).toBe(204);
    const sc = String(res.headers['set-cookie']);
    expect(sc).toMatch(/^ss_admin=/);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\/api\/admin/);
    expect(sc).toMatch(/Max-Age=43200/);
    expect(sc).not.toMatch(/Secure/);
    expect(decodeURIComponent(cookieValue(sc, 'ss_admin'))).toMatch(/^adm\.\d{13}\.[0-9a-f]{32}\./);
    const both = `${site}; ss_admin=${cookieValue(sc, 'ss_admin')}`;
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: both } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/health', headers: { cookie: both } })).statusCode).toBe(200);
    const https = await adminLoginReq(ADMIN_PASSWORD, site, { 'x-forwarded-proto': 'https' });
    expect(String(https.headers['set-cookie'])).toMatch(/Secure/);
  });

  it('admin login works without any site session (owner 2026-12-12); the site password does not open admin', async () => {
    const alone = await adminLoginReq(ADMIN_PASSWORD, '');
    expect(alone.statusCode).toBe(204);
    expect(alone.cookies.find((c) => c.name === 'ss_session')).toBeUndefined(); // no site session is created
    const adminOnly = `ss_admin=${alone.cookies.find((c) => c.name === 'ss_admin')!.value}`;
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: adminOnly } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/health', headers: { cookie: adminOnly } })).statusCode).toBe(200);
    expect((await adminLoginReq(PASSWORD, '')).json().error.code).toBe('invalid_password');
    const site = await login(h.app);
    const res = await adminLoginReq(PASSWORD, site);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_password');
    // And the admin password does not open the site.
    const siteWithAdminPw = await h.app.inject({ method: 'POST', url: '/api/auth/login', headers: JSON_HEADERS, payload: { password: ADMIN_PASSWORD } });
    expect(siteWithAdminPw.statusCode).toBe(401);
  });

  it('a site cookie value sent as ss_admin -> 401; an admin cookie alone works for admin routes only', async () => {
    const site = await login(h.app);
    const siteValue = site.slice('ss_session='.length);
    const swapped = await h.app.inject({ method: 'GET', url: '/api/admin/health', headers: { cookie: `${site}; ss_admin=${siteValue}` } });
    expect(swapped.statusCode).toBe(401);
    expect(swapped.json().error.code).toBe('admin_required');
    const both = await adminLogin(h.app, site);
    const adminOnly = both.split('; ').find((c) => c.startsWith('ss_admin='))!;
    const noSite = await h.app.inject({ method: 'GET', url: '/api/admin/health', headers: { cookie: adminOnly } });
    expect(noSite.statusCode).toBe(200);
    // The admin value is not a site session either.
    const adminAsSite = await h.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie: `ss_session=${adminOnly.slice('ss_admin='.length)}` } });
    expect(adminAsSite.statusCode).toBe(401);
  });

  it('wrong admin password -> 401; the 6th failure -> 429 with Retry-After, while site login still works', async () => {
    const site = await login(h.app);
    for (let i = 0; i < 5; i++) expect((await adminLoginReq(`wrong-admin-${i}-pw`, site)).statusCode).toBe(401);
    const sixth = await adminLoginReq('wrong-admin-6-pw', site);
    expect(sixth.statusCode).toBe(429);
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    expect((await adminLoginReq(ADMIN_PASSWORD, site)).statusCode).toBe(429);
    // Independent limiter: the site login is unaffected.
    expect((await h.app.inject({ method: 'POST', url: '/api/auth/login', headers: JSON_HEADERS, payload: { password: PASSWORD } })).statusCode).toBe(204);
    const all = h.logs.join('\n');
    expect(all).toContain('failed admin login');
    expect(all).not.toContain('wrong-admin-');
    expect(all).not.toContain(ADMIN_PASSWORD);
  });

  it('10 admin failures from rotating addresses no longer lock the owner out (M1 / L3)', async () => {
    const site = await login(h.app);
    for (let i = 0; i < 10; i++) {
      expect((await adminLoginReq('wrong-admin-password', site, { 'x-forwarded-for': `10.1.0.${i}` })).statusCode).toBe(401);
    }
    expect((await adminLoginReq(ADMIN_PASSWORD, site, { 'x-forwarded-for': '10.9.9.9' })).statusCode).toBe(204);
  });

  it('admin logout revokes admin sessions but keeps the site session', async () => {
    const site = await login(h.app);
    const both = await adminLogin(h.app, site);
    const out = await h.app.inject({ method: 'POST', url: '/api/admin/auth/logout', headers: { ...JSON_HEADERS, cookie: both } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/ss_admin=;.*Path=\/api\/admin/);
    // The copied admin cookie stops working; the site session still works.
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: both } })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: site } })).statusCode).toBe(200);
    // A new admin login works again.
    const again = await adminLogin(h.app, site);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: again } })).statusCode).toBe(200);
  });

  it('site logout ends site sessions only; the independent admin session stays', async () => {
    const site = await login(h.app);
    const both = await adminLogin(h.app, site);
    await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...JSON_HEADERS, cookie: site } });
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: site } })).statusCode).toBe(401);
    const oldAdmin = both.split('; ').find((c) => c.startsWith('ss_admin='))!;
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: oldAdmin } })).statusCode).toBe(200);
  });

  it('an admin-only session opens no non-admin route (every registered route is enumerated)', async () => {
    const alone = await adminLoginReq(ADMIN_PASSWORD, '');
    const value = alone.cookies.find((c) => c.name === 'ss_admin')!.value;
    const publicRoutes = new Set(['/api/auth/login', '/api/auth/logout', '/api/healthz', '/robots.txt', '/*', '/']);
    const userRoutes = h.routes.filter((r) => !r.url.startsWith('/api/admin/') && !publicRoutes.has(r.url));
    expect(userRoutes.map((r) => r.url)).toEqual(expect.arrayContaining(['/api/episodes', '/api/auth/me', '/api/events']));
    // The cookie is scoped to Path=/api/admin, but even sent by hand (also as the site cookie) it opens nothing.
    for (const cookie of [`ss_admin=${value}`, `ss_session=${value}`]) {
      for (const r of userRoutes) {
        const url = r.url.replace(/:[a-zA-Z]+/g, '00000000-0000-4000-8000-000000000000');
        const res = await h.app.inject({
          method: r.method as 'GET',
          url,
          headers: r.method === 'GET' || r.method === 'HEAD' ? { cookie } : { ...JSON_HEADERS, cookie },
        });
        expect(res.statusCode, `${r.method} ${url}`).toBe(401);
        if (r.method !== 'HEAD') expect(res.json().error.code, `${r.method} ${url}`).toBe('unauthorized');
      }
    }
  });

  it('a changed ADMIN_PASSWORD at start revokes admin sessions; the same password keeps them', async () => {
    const site = await login(h.app);
    const both = await adminLogin(h.app, site);
    const boot = async (adminPassword: string) => {
      const env = loadEnv({ ...Object.fromEntries(Object.entries(h.env).filter(([, v]) => typeof v === 'string')), ADMIN_PASSWORD: adminPassword } as Record<string, string>);
      const runner = new Runner({ db: h.db, env, dataDir: h.dataDir, executor: createMockExecutor(2) });
      const { app } = await buildApp({ env, db: h.db, runner, dataDir: h.dataDir });
      const res = await app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: both } });
      await app.close();
      return res.statusCode;
    };
    expect(await boot(ADMIN_PASSWORD)).toBe(200);
    expect(await boot('a-new-admin-password')).toBe(401);
  });

  it('/api/events drops admin-only events; /api/admin/events carries them and needs the admin session', async () => {
    const site = await login(h.app);
    const both = await adminLogin(h.app, site);
    await h.app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/api/admin/events?after=0`, { headers: { cookie: site } })).status).toBe(401);
    insertEvent(h.db, { episodeId: null, type: 'log', payload: { msg: 'admin only' } });
    insertEvent(h.db, { episodeId: null, type: 'health.changed', payload: { ok: true } });
    insertEvent(h.db, { episodeId: null, type: 'runner.state', payload: { paused: false } });
    const siteStream = sseClient(`${base}/api/events?after=0`, { cookie: site });
    const adminStream = sseClient(`${base}/api/admin/events?after=0`, { cookie: both });
    await waitFor(() => siteStream.events.length >= 1 && adminStream.events.length >= 3);
    await new Promise((r) => setTimeout(r, 100));
    expect(siteStream.events.map((e) => e.event)).toEqual(['runner.state']);
    expect(adminStream.events.map((e) => e.event)).toEqual(['log', 'health.changed', 'runner.state']);
    await siteStream.close();
    await adminStream.close();
  });
});
