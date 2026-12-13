import { afterEach, describe, expect, it } from 'vitest';
import { harness, JSON_HEADERS, login, type Harness } from './helpers';

/** GENERATION_ENABLED: on by default (owner correction 2026-12-12); `false` is an emergency stop. */
let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
const brief = { prompt: 'A lighthouse keeper finds a letter from the future', genre: 'drama', visualStyle: 'neo-noir', targetSec: 60, language: 'en', aspect: '16:9' };
const count = (table: string) => (h!.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n);

describe('generation switch', () => {
  it('default (unset) is on: creates', async () => {
    h = await harness({ GENERATION_ENABLED: '' }, { startRunner: false });
    expect(h.env.GENERATION_ENABLED).toBe(true);
    const cookie = await login(h.app);
    const res = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
    expect(res.statusCode).toBe(201);
    expect((await h.app.inject({ method: 'GET', url: '/api/create-quota', headers: { cookie } })).json()).toMatchObject({ generationEnabled: true, allowed: true });
  });

  it('GENERATION_ENABLED=false: 503 generation_disabled, no episode, no creation counted, nothing for the runner', async () => {
    h = await harness({ GENERATION_ENABLED: 'false' });
    expect(h.env.GENERATION_ENABLED).toBe(false);
    const cookie = await login(h.app);
    for (const payload of [brief, { prompt: 'x' }]) {
      const res = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('generation_disabled');
    }
    expect(count('episodes')).toBe(0);
    expect(count('episode_creations')).toBe(0);
    expect(count('events')).toBe(0);
    const quota = (await h.app.inject({ method: 'GET', url: '/api/create-quota', headers: { cookie } })).json();
    expect(quota).toMatchObject({ generationEnabled: false, allowed: false });
    expect((await h.app.inject({ method: 'GET', url: '/api/config', headers: { cookie } })).json().generationEnabled).toBe(false);
  });

  it('GENERATION_ENABLED=true: creates as before', async () => {
    h = await harness({ GENERATION_ENABLED: 'true' }, { startRunner: false });
    const cookie = await login(h.app);
    const res = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
    expect(res.statusCode).toBe(201);
    expect(count('episodes')).toBe(1);
    expect(count('episode_creations')).toBe(1);
    const quota = (await h.app.inject({ method: 'GET', url: '/api/create-quota', headers: { cookie } })).json();
    expect(quota).toMatchObject({ generationEnabled: true, allowed: true });
    expect((await h.app.inject({ method: 'GET', url: '/api/config', headers: { cookie } })).json().generationEnabled).toBe(true);
  });

  it('runner paused by the admin: refused, nothing queued; accepted again after resume', async () => {
    h = await harness({}, { startRunner: false });
    const cookie = await login(h.app);
    const post = () => h!.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
    h.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('runner_paused', '1')");
    const res = await post();
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('generation_disabled');
    expect(count('episodes')).toBe(0);
    expect(count('episode_creations')).toBe(0);
    h.db.run("UPDATE settings SET value = '0' WHERE key = 'runner_paused'");
    expect((await post()).statusCode).toBe(201);
  });
});
