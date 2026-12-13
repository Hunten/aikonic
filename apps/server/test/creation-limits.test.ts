import { afterEach, describe, expect, it } from 'vitest';
import { recordCreation } from '@serial/core/db/repos/creations';
import { adminLogin, harness, JSON_HEADERS, login, type Harness } from './helpers';

const brief = { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' };

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function setup(over: Record<string, string> = {}) {
  h = await harness(
    { CREATE_LIMIT_PER_SESSION_HOUR: '3', CREATE_LIMIT_PER_HOUR: '6', CREATE_LIMIT_PER_DAY: '20', MAX_QUEUE_SIZE: '50', ...over },
    { startRunner: false },
  );
  const app = h.app;
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, cookie: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: { ...JSON_HEADERS, cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : null, headers: res.headers };
  };
  const create = (cookie: string) => call('POST', '/api/episodes', cookie, brief);
  /** create + cancel + delete: the episode row is gone, the creation still counts. */
  const cycle = async (cookie: string) => {
    const r = await create(cookie);
    if (r.status !== 201) return r;
    const id = r.body.episode.id as string;
    expect((await call('POST', `/api/admin/episodes/${id}/cancel`, await adminLogin(app, cookie))).status).toBe(200);
    expect((await call('DELETE', `/api/admin/episodes/${id}`, await adminLogin(app, cookie))).status).toBe(204);
    return r;
  };
  return { h, call, create, cycle };
}

describe('creation limits (L1)', () => {
  it('create + cancel + delete cycles count: the 4th of one session in an hour -> 429 create_limit_session', async () => {
    const { h, call, cycle } = await setup();
    const a = await login(h.app);
    for (let i = 0; i < 3; i++) expect((await cycle(a)).status).toBe(201);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM episodes')?.n).toBe(0);
    const fourth = await cycle(a);
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('create_limit_session');
    expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(3000);
    expect(Number(fourth.headers['retry-after'])).toBeLessThanOrEqual(3600);
    // The quota endpoint agrees; nothing was recorded for the refused request.
    const q = await call('GET', '/api/create-quota', a);
    expect(q.body.allowed).toBe(false);
    expect(q.body.block.code).toBe('create_limit_session');
    expect(q.body.used).toEqual({ session: 3, hour: 3, day: 3 });
    // Signing in again is a new session, but the global hourly cap still holds (6).
    const b = await login(h.app);
    for (let i = 0; i < 3; i++) expect((await cycle(b)).status).toBe(201);
    const c = await login(h.app);
    const r = await cycle(c);
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('create_limit_hour');
  });

  it('the daily cap (20) is counted across hours; refused requests (invalid, queue full) consume nothing', async () => {
    const { h, call, create } = await setup({ MAX_QUEUE_SIZE: '1' });
    const a = await login(h.app);
    const now = Date.now();
    // 19 creations spread over the last 23 hours by other sessions.
    for (let i = 0; i < 19; i++) recordCreation(h.db, `other-${i}`, now - (2 + i) * 3600_000 + i);
    expect((await call('POST', '/api/episodes', a, { ...brief, prompt: 'x' })).status).toBe(400);
    expect((await create(a)).status).toBe(201);
    const q = await call('GET', '/api/create-quota', a);
    expect(q.body.used.day).toBe(20);
    const refused = await create(a);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('create_limit_day');
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM episode_creations')?.n).toBe(20);
  });

  it('queue_full does not consume a creation', async () => {
    const { h, create } = await setup({ MAX_QUEUE_SIZE: '1' });
    const a = await login(h.app);
    expect((await create(a)).status).toBe(201);
    expect((await create(a)).status).toBe(409);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM episode_creations')?.n).toBe(1);
  });

  it('old rows leave the windows; admin sees the counters; a site session cannot read them', async () => {
    const { h, call, create } = await setup();
    const a = await login(h.app);
    const now = Date.now();
    for (let i = 0; i < 6; i++) recordCreation(h.db, 'old', now - 3600_000 - 1000 - i);
    expect((await create(a)).status).toBe(201);
    expect((await call('GET', '/api/admin/creations', a)).status).toBe(401);
    const both = await adminLogin(h.app, a);
    const r = await call('GET', '/api/admin/creations', both);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ hour: 1, day: 7, sessionsLastHour: 1, limits: { perSessionHour: 3, perHour: 6, perDay: 20 } });
  });

  it('defaults are 3 per session per hour, 6 per hour, 20 per day', async () => {
    const { loadEnv } = await import('@serial/core/env');
    const env = loadEnv({ APP_PASSWORD: 'p'.repeat(12), ADMIN_PASSWORD: 'q'.repeat(12), SESSION_SECRET: 'a'.repeat(64) });
    expect([env.CREATE_LIMIT_PER_SESSION_HOUR, env.CREATE_LIMIT_PER_HOUR, env.CREATE_LIMIT_PER_DAY]).toEqual([3, 6, 20]);
  });
});
