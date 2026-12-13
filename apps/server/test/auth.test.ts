import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminLogin, harness, JSON_HEADERS, login, PASSWORD, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  h = await harness({}, { startRunner: false });
});
afterEach(async () => {
  await h.close();
});

const loginReq = (password: string, extra: Record<string, string> = {}) =>
  h.app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...JSON_HEADERS, ...extra }, payload: { password } });

describe('password wall', () => {
  it('wrong password -> 401 with the error format', async () => {
    const res = await loginReq('wrong-password-xyz');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'invalid_password', message: expect.any(String) } });
  });

  it('6th wrong attempt from one IP -> 429 with Retry-After', async () => {
    for (let i = 0; i < 5; i++) expect((await loginReq(`wrong-${i}-password`)).statusCode).toBe(401);
    const sixth = await loginReq('wrong-6-password');
    expect(sixth.statusCode).toBe(429);
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    // Even the right password is refused while blocked.
    expect((await loginReq(PASSWORD)).statusCode).toBe(429);
  });

  it('correct password -> 204 and an HttpOnly, SameSite=Lax cookie', async () => {
    const res = await loginReq(PASSWORD);
    expect(res.statusCode).toBe(204);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/^ss_session=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Max-Age=604800/);
    expect(setCookie).not.toMatch(/Secure/); // plain http, COOKIE_SECURE=auto
  });

  it('cookie is Secure when the request came over https through the loopback proxy', async () => {
    const res = await loginReq(PASSWORD, { 'x-forwarded-proto': 'https' });
    expect(String(res.headers['set-cookie'])).toMatch(/Secure/);
  });

  it('20 failures from rotating addresses do not lock the correct password out (M1)', async () => {
    for (let i = 0; i < 20; i++) {
      const res = await loginReq('wrong-password-xyz', { 'x-forwarded-for': `2001:db8:${i.toString(16)}::1` });
      expect(res.statusCode).toBe(401);
    }
    expect((await loginReq(PASSWORD, { 'x-forwarded-for': '10.9.9.9' })).statusCode).toBe(204);
    expect((await loginReq(PASSWORD)).statusCode).toBe(204);
  });

  it('rotating IPv6 addresses inside one /64 share one bucket (6th -> 429)', async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await loginReq('wrong-password-xyz', { 'x-forwarded-for': `2001:db8:1:2::${i}` })).statusCode).toBe(401);
    }
    const sixth = await loginReq('wrong-password-xyz', { 'x-forwarded-for': '2001:db8:1:2:ffff:1:2:3' });
    expect(sixth.statusCode).toBe(429);
    // Another /64 and an IPv4 client are not affected.
    expect((await loginReq(PASSWORD, { 'x-forwarded-for': '2001:db8:1:3::1' })).statusCode).toBe(204);
    expect((await loginReq(PASSWORD, { 'x-forwarded-for': '203.0.113.7' })).statusCode).toBe(204);
  });

  it('the rightmost X-Forwarded-For entry is the client (a spoofed left entry is ignored)', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await loginReq('wrong-password-xyz', { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.9` })).statusCode).toBe(401);
    }
    expect((await loginReq(PASSWORD, { 'x-forwarded-for': '198.51.100.77, 203.0.113.9' })).statusCode).toBe(429);
    expect((await loginReq(PASSWORD, { 'x-forwarded-for': '203.0.113.9, 198.51.100.77' })).statusCode).toBe(204);
  });

  it('protected route without cookie -> 401; with cookie -> 200; /auth/me works', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/api/episodes' })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
    const cookie = await login(h.app);
    expect((await h.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json()).toEqual({ ok: true });
  });

  it('a tampered cookie -> 401', async () => {
    const cookie = await login(h.app);
    const [name, value] = cookie.split('=') as [string, string];
    const decoded = decodeURIComponent(value);
    const tampered = decoded.replace(/^\d/, (d) => String((Number(d) + 1) % 10));
    for (const v of [tampered, decoded.split('.').slice(0, 2).join('.'), 'garbage']) {
      const res = await h.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie: `${name}=${encodeURIComponent(v)}` } });
      expect(res.statusCode).toBe(401);
    }
  });

  it('POST with a foreign Origin -> 403; missing Origin -> 403; non-JSON -> 415', async () => {
    const cookie = await login(h.app);
    const foreign = await h.app.inject({
      method: 'POST',
      url: '/api/admin/runner/pause',
      headers: { ...JSON_HEADERS, origin: 'https://evil.example', cookie },
    });
    expect(foreign.statusCode).toBe(403);
    const missing = await h.app.inject({
      method: 'POST',
      url: '/api/admin/runner/pause',
      headers: { 'content-type': 'application/json', host: 'localhost:3000', cookie },
    });
    expect(missing.statusCode).toBe(403);
    const form = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: JSON_HEADERS.origin, host: JSON_HEADERS.host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: `password=${PASSWORD}`,
    });
    expect(form.statusCode).toBe(415);
    // Site session only: the admin route refuses (admin password needed), and nothing changed.
    const siteOnly = await h.app.inject({ method: 'POST', url: '/api/admin/runner/pause', headers: { ...JSON_HEADERS, cookie } });
    expect(siteOnly.statusCode).toBe(401);
    expect(siteOnly.json().error.code).toBe('admin_required');
    expect(h.runner.isPaused).toBe(false);
    const both = await adminLogin(h.app, cookie);
    const ok = await h.app.inject({ method: 'POST', url: '/api/admin/runner/pause', headers: { ...JSON_HEADERS, cookie: both } });
    expect(ok.statusCode).toBe(200);
  });

  it('logout clears the cookie', async () => {
    await login(h.app);
    const res = await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: JSON_HEADERS });
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['set-cookie'])).toMatch(/ss_session=;/);
  });

  it('the password never appears in the logs', async () => {
    await loginReq('wrong-password-xyz');
    await loginReq(PASSWORD);
    const all = h.logs.join('\n');
    expect(h.logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain('wrong-password-xyz');
  });

  it('noindex header, robots.txt and healthz are public', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/robots.txt' });
    expect(r.body).toContain('Disallow: /');
    const hz = await h.app.inject({ method: 'GET', url: '/api/healthz' });
    expect(hz.statusCode).toBe(200);
    expect(hz.headers['x-robots-tag']).toMatch(/noindex/);
    const unknown = await h.app.inject({ method: 'GET', url: '/api/nope', headers: { cookie: await login(h.app) } });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('not_found');
  });
});

describe('route-based guard (no raw-URL decisions)', () => {
  const variants = ['/%61pi', '/a%70i', '/%61%70%69', '/API', '/Api', '//api', '/api/', '/./api'];

  it('GET variants of protected routes never return data without a cookie', async () => {
    for (const v of variants) {
      for (const tail of ['/episodes', '/admin/health', '/admin/log', '/config']) {
        const res = await h.app.inject({ method: 'GET', url: `${v}${tail}` });
        expect([401, 404], `${v}${tail} -> ${res.statusCode}`).toContain(res.statusCode);
        expect(res.body).not.toMatch(/"episodes"|"checks"|"events"|"genres"/);
      }
    }
  });

  it('SSE variants without a cookie get 401/404, never a stream', async () => {
    for (const v of variants) {
      const res = await h.app.inject({ method: 'GET', url: `${v}/events?after=0` });
      expect([401, 404], `${v}/events -> ${res.statusCode}`).toContain(res.statusCode);
      expect(String(res.headers['content-type'] ?? '')).not.toMatch(/event-stream/);
    }
  });

  it('POST variants without Origin/cookie are refused and change nothing', async () => {
    for (const v of variants) {
      const res = await h.app.inject({ method: 'POST', url: `${v}/admin/runner/pause`, headers: { 'content-type': 'text/plain' }, payload: 'x' });
      expect([401, 403, 404, 415], `${v} -> ${res.statusCode}`).toContain(res.statusCode);
      const created = await h.app.inject({
        method: 'POST',
        url: `${v}/episodes`,
        headers: { 'content-type': 'application/json', origin: 'https://evil.example', host: 'localhost:3000' },
        payload: { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' },
      });
      expect([401, 403, 404]).toContain(created.statusCode);
    }
    expect(h.runner.isPaused).toBe(false);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM episodes')?.n).toBe(0);
  });

  it('an encoded path with a valid cookie still needs a matching Origin for mutations', async () => {
    const cookie = await login(h.app);
    const res = await h.app.inject({
      method: 'POST',
      url: '/%61pi/admin/runner/pause',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', host: 'localhost:3000', cookie },
    });
    expect(res.statusCode).toBe(403);
  });

  it('every registered API route except the public ones requires a session', async () => {
    const routes = h.app.printRoutes({ commonPrefix: false });
    expect(routes).toContain('episodes');
    const protectedUrls = ['/api/episodes', '/api/config', '/api/events', '/api/admin/health', '/api/admin/log', '/api/admin/usage', '/api/auth/me'];
    for (const u of protectedUrls) expect((await h.app.inject({ method: 'GET', url: u })).statusCode, u).toBe(401);
  });

  it('logout revokes the session cookie (a copied cookie stops working)', async () => {
    const cookie = await login(h.app);
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...JSON_HEADERS, cookie } });
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
    const fresh = await login(h.app);
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: fresh } })).statusCode).toBe(200);
  });

  it('sends anti-framing and CSP headers', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/healthz' });
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(res.headers['strict-transport-security']).toBeUndefined();
    const https = await h.app.inject({ method: 'GET', url: '/api/healthz', headers: { 'x-forwarded-proto': 'https' } });
    expect(https.headers['strict-transport-security']).toMatch(/max-age/);
  });
});
