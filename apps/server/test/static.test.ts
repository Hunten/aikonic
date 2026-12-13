import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '@serial/core/db/client';
import { migrate } from '@serial/core/db/migrate';
import { loadEnv } from '@serial/core/env';
import { createMockExecutor } from '@serial/core/providers/mock/executor';
import { Runner } from '@serial/core/runner/runner';
import { buildApp } from '../src/app';
import { ADMIN_PASSWORD, JSON_HEADERS, PASSWORD } from './helpers';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('production static serving', () => {
  it('serves built files (also ones built after start), SPA fallback, never data/', async () => {
    const root = mkdtempSync(join(process.env.SERIAL_TEST_TMP ?? tmpdir(), 'serial-static-'));
    dirs.push(root);
    const dist = join(root, 'dist');
    const dataDir = join(root, 'data');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>SPA</title>');
    writeFileSync(join(dist, 'assets', 'a.js'), 'console.log(1)');
    const env = loadEnv({ APP_PASSWORD: 'test-password-123', ADMIN_PASSWORD: 'admin-password-456', SESSION_SECRET: 'd'.repeat(64) });
    const db = openDb(join(dataDir, 'app.db'));
    migrate(db);
    const runner = new Runner({ db, env, dataDir, executor: createMockExecutor(1), skipLock: true });
    const { app } = await buildApp({ env, db, runner, dataDir, webDist: dist });
    expect((await app.inject('/assets/a.js')).body).toBe('console.log(1)');
    writeFileSync(join(dist, 'assets', 'b.js'), 'console.log(2)');
    expect((await app.inject('/assets/b.js')).body).toBe('console.log(2)');
    const home = await app.inject('/');
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('<title>SPA</title>');
    expect(home.headers['cache-control']).toBe('no-store');
    expect(home.headers['x-content-type-options']).toBe('nosniff');
    expect((await app.inject('/?x=1')).statusCode).toBe(200);
    const spa = await app.inject('/episodes/123');
    expect(spa.statusCode).toBe(200);
    expect(spa.body).toContain('<title>SPA</title>');
    expect((await app.inject('/assets/missing.js')).statusCode).toBe(404);
    expect((await app.inject('/data/app.db')).statusCode).toBe(404);
    expect((await app.inject('/../data/app.db')).body).not.toContain('SQLite');
    expect((await app.inject('/api/episodes')).statusCode).toBe(401);
    await app.close();
    db.close();
  });

  it('REVIEW-PAGES item 2: /private/* (Monetising chunk + images) only for a site session, never public, never admin', async () => {
    const root = mkdtempSync(join(process.env.SERIAL_TEST_TMP ?? tmpdir(), 'serial-private-'));
    dirs.push(root);
    const dist = join(root, 'dist');
    const priv = join(root, 'dist-private');
    const dataDir = join(root, 'data');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>SPA</title>');
    writeFileSync(join(dist, 'assets', 'index-a.js'), 'import("../private/Monetising-x.js")');
    writeFileSync(join(priv, 'Monetising-x.js'), 'export const t = "Ways to earn";');
    writeFileSync(join(priv, 'ads-x.avif'), 'AVIF');
    const env = loadEnv({ APP_PASSWORD: PASSWORD, ADMIN_PASSWORD, SESSION_SECRET: 'd'.repeat(64) });
    const db = openDb(join(dataDir, 'app.db'));
    migrate(db);
    const runner = new Runner({ db, env, dataDir, executor: createMockExecutor(1), skipLock: true });
    const { app } = await buildApp({ env, db, runner, dataDir, webDist: dist });
    const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

    const siteRes = await app.inject({ method: 'POST', url: '/api/auth/login', headers: JSON_HEADERS, payload: { password: PASSWORD } });
    const site = `ss_session=${siteRes.cookies.find((c) => c.name === 'ss_session')!.value}`;
    const adminRes = await app.inject({ method: 'POST', url: '/api/admin/auth/login', headers: { ...JSON_HEADERS, cookie: site }, payload: { password: ADMIN_PASSWORD } });
    const adminValue = adminRes.cookies.find((c) => c.name === 'ss_admin')!.value;
    const adminOnly = `ss_admin=${adminValue}`;

    // No cookie, admin cookie alone, admin value forced into the site cookie name, a forged cookie: 401, no body text.
    for (const cookie of [undefined, adminOnly, `ss_session=${adminValue}`, 'ss_session=forged']) {
      for (const url of ['/private/Monetising-x.js', '/private/ads-x.avif', '/private/missing.js']) {
        const r = await get(url, cookie);
        expect(r.statusCode, `${url} ${cookie}`).toBe(401);
        expect(r.body).not.toContain('Ways to earn');
      }
    }
    // Other spellings never reach the private files through the public static root.
    for (const url of ['/PRIVATE/Monetising-x.js', '/Private/ads-x.avif', '/%70rivate/Monetising-x.js', '//private/Monetising-x.js',
      '/assets/../private/Monetising-x.js', '/assets/%2e%2e/private/Monetising-x.js', '/dist-private/Monetising-x.js',
      '/../dist-private/Monetising-x.js', '/%2e%2e/dist-private/Monetising-x.js', '/private', '/private/']) {
      const r = await get(url);
      expect(r.body, url).not.toContain('Ways to earn');
      expect(r.body, url).not.toBe('AVIF');
    }

    // Site session: served, with the CSP and a cache rule that keeps shared caches out and revalidates.
    const js = await get('/private/Monetising-x.js', site);
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('Ways to earn');
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.headers['cache-control']).toBe('private, no-cache');
    expect(js.headers['content-security-policy']).toContain("script-src 'self'");
    const img = await get('/private/ads-x.avif', site);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/avif');
    // Revalidation (304) also needs the session.
    const etag = String(js.headers.etag);
    expect((await app.inject({ method: 'GET', url: '/private/Monetising-x.js', headers: { cookie: site, 'if-none-match': etag } })).statusCode).toBe(304);
    expect((await app.inject({ method: 'GET', url: '/private/Monetising-x.js', headers: { 'if-none-match': etag } })).statusCode).toBe(401);
    // Not listable, missing files 404 for a session, a file from a rebuild after start is served.
    expect((await get('/private/', site)).statusCode).not.toBe(200);
    expect((await get('/private/missing.js', site)).statusCode).toBe(404);
    writeFileSync(join(priv, 'Monetising-y.js'), 'export const t = 2;');
    expect((await get('/private/Monetising-y.js', site)).body).toBe('export const t = 2;');

    // Public parts unchanged: the shell (login page and /monetising route itself), the main bundle, the API gate.
    for (const url of ['/', '/login', '/monetising', '/lobby']) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(200);
      expect(r.body).toContain('<title>SPA</title>');
    }
    expect((await get('/assets/index-a.js')).statusCode).toBe(200);
    expect((await get('/monetising/ads.avif')).statusCode).toBe(404);
    expect((await get('/api/episodes')).statusCode).toBe(401);
    await app.close();
    db.close();
  });
});
