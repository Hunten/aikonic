import { afterEach, describe, expect, it } from 'vitest';
import { harness, JSON_HEADERS, type Harness } from './helpers';

/** SITE_PASSWORD_REQUIRED=false: the site is open; /admin still needs its password. */
let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
const brief = { prompt: 'A lighthouse keeper finds a letter from the future', genre: 'drama', visualStyle: 'neo-noir', targetSec: 60, language: 'en', aspect: '16:9' };

describe('open site', () => {
  it('no password: a visitor gets a session and can create; admin stays closed', async () => {
    h = await harness({ SITE_PASSWORD_REQUIRED: 'false' }, { startRunner: false });
    const me = await h.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(me.json()).toEqual({ ok: true, open: true });
    expect(String(me.headers['set-cookie'])).toMatch(/HttpOnly/i);
    expect((await h.app.inject({ method: 'POST', url: '/api/episodes', headers: JSON_HEADERS, payload: brief })).statusCode).toBe(201);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/episodes' })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me' })).statusCode).toBe(401);
  });

  it('default keeps the password wall', async () => {
    h = await harness({}, { startRunner: false });
    expect((await h.app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
  });
});
