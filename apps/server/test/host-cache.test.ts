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
import { hostName } from '../src/http/auth';
import { PASSWORD } from './helpers';

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function app(over: Record<string, string> = {}) {
  const root = mkdtempSync(join(process.env.SERIAL_TEST_TMP ?? tmpdir(), 'serial-host-'));
  dirs.push(root);
  const dist = join(root, 'dist');
  const dataDir = join(root, 'data');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  mkdirSync(join(dist, 'posters'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>SPA</title>');
  writeFileSync(join(dist, 'assets', 'index-CIfOhhfs.js'), 'console.log(1)');
  writeFileSync(join(dist, 'assets', 'index-BuZOZUOT.css'), 'body{}');
  writeFileSync(join(dist, 'posters', 'concept-a.avif'), 'AVIF');
  const env = loadEnv({ APP_PASSWORD: PASSWORD, ADMIN_PASSWORD: 'admin-password-456', SESSION_SECRET: 'd'.repeat(64), ...over });
  const db = openDb(join(dataDir, 'app.db'));
  migrate(db);
  const runner = new Runner({ db, env, dataDir, executor: createMockExecutor(1), skipLock: true });
  const built = await buildApp({ env, db, runner, dataDir, webDist: dist });
  closers.push(async () => {
    await built.app.close();
    db.close();
  });
  return built.app;
}

describe('Host allowlist (L5)', () => {
  it('parses Host headers', () => {
    expect(hostName('example.com')).toBe('example.com');
    expect(hostName('example.com:443')).toBe('example.com');
    expect(hostName('localhost:3000')).toBe('localhost');
    expect(hostName('[::1]:3000')).toBe('::1');
    expect(hostName('evil.example@example.com')).toBeNull();
    expect(hostName('example.com:99999999')).toBeNull();
    expect(hostName(undefined)).toBeNull();
  });

  it('default hosts (example.com, localhost, 127.0.0.1, any port) pass; others get 421 everywhere', async () => {
    const a = await app();
    for (const host of ['example.com', 'example.com:443', 'localhost:3000', 'localhost', '127.0.0.1:3299', 'example.com']) {
      expect((await a.inject({ url: '/api/healthz', headers: { host } })).statusCode, host).toBe(200);
    }
    const urls = ['/', '/login', '/privacy', '/episodes/1', '/index.html', '/assets/index-CIfOhhfs.js', '/posters/concept-a.avif', '/api/healthz', '/api/nope', '/robots.txt', '/api/episodes', '/nope.js', '/private/x.js'];
    for (const host of ['evil.example', 'example.com.evil.example', 'evil.example:3000', 'example.com.', '0.0.0.0', '[::1]']) {
      for (const url of urls) {
        const res = await a.inject({ url, headers: { host } });
        expect(res.statusCode, `${host} ${url}`).toBe(421);
        expect(res.json().error.code).toBe('bad_host');
        expect(res.body).not.toContain('SPA');
        expect(res.headers['x-frame-options']).toBe('DENY');
      }
    }
    // Login with Host and Origin both evil: refused before the password is looked at.
    const login = await a.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: 'evil.example', origin: 'http://evil.example', 'content-type': 'application/json' },
      payload: { password: PASSWORD },
    });
    expect(login.statusCode).toBe(421);
    expect(login.headers['set-cookie']).toBeUndefined();
    // X-Forwarded-Host cannot smuggle an allowed name in (the raw Host header decides).
    const fwd = await a.inject({ url: '/api/healthz', headers: { host: 'evil.example', 'x-forwarded-host': 'example.com' } });
    expect(fwd.statusCode).toBe(421);
    const fwd2 = await a.inject({ url: '/api/healthz', headers: { host: 'example.com', 'x-forwarded-host': 'evil.example' } });
    expect(fwd2.statusCode).toBe(200);
  });

  it('ALLOWED_HOSTS replaces the list', async () => {
    const a = await app({ ALLOWED_HOSTS: 'jury.example, test.localhost' });
    expect((await a.inject({ url: '/api/healthz', headers: { host: 'test.localhost:3299' } })).statusCode).toBe(200);
    expect((await a.inject({ url: '/api/healthz', headers: { host: 'jury.example' } })).statusCode).toBe(200);
    expect((await a.inject({ url: '/api/healthz', headers: { host: 'example.com' } })).statusCode).toBe(421);
  });
});

describe('cache headers (L4)', () => {
  it('SPA shell no-store everywhere; hashed assets immutable; stable names revalidate', async () => {
    const a = await app();
    for (const url of ['/', '/login', '/privacy', '/episodes/123', '/index.html']) {
      const res = await a.inject(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.body).toContain('SPA');
      expect(res.headers['cache-control'], url).toBe('no-store');
    }
    for (const url of ['/assets/index-CIfOhhfs.js', '/assets/index-BuZOZUOT.css']) {
      expect((await a.inject(url)).headers['cache-control'], url).toBe('public, max-age=31536000, immutable');
    }
    expect((await a.inject('/posters/concept-a.avif')).headers['cache-control']).toBe('public, max-age=0');
  });
});
