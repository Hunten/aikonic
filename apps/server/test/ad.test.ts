import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAd, listLibrary } from '@serial/core/media/library';
import { PUBLIC_ROUTES } from '../src/app';
import { adminLogin, harness, login, type Harness } from './helpers';

/** DECISIONS 2026-12-12 night, item 12: the "YOUR AD HERE" loop, hidden like the intro, site session only. */
let h: Harness;
let cookie: string;
const SIZE = 3000;
const VIDEO = Buffer.from(Array.from({ length: SIZE }, (_, i) => (i * 11) % 251));
const TEXTS = { title: 'Ad', meta: 'Ad', episode: 'Ad', synopsis: '' };

function put(slug: string, kind = 'ad', video: 'file' | 'symlink' = 'file') {
  const dir = join(h.dataDir, 'library', slug);
  mkdirSync(dir, { recursive: true });
  const m = { version: 1, slug, kind, durationMs: 20_000, width: 1280, height: 720, size: SIZE, sha256: 'c'.repeat(64), importedAt: '2026-12-12T00:00:00.000Z', texts: { en: TEXTS, ro: TEXTS } };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  if (video === 'file') writeFileSync(join(dir, 'video.mp4'), VIDEO);
  else symlinkSync(join(h.dataDir, 'app.db'), join(dir, 'video.mp4'));
}

beforeEach(async () => {
  h = await harness({}, { startRunner: false });
  cookie = await login(h.app);
});
afterEach(async () => h.close());
const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers });

describe('ad loop', () => {
  it('absent: /api/library says ad null, the routes 404', async () => {
    expect((await get('/api/library', { cookie })).json().ad).toBeNull();
    expect((await get('/api/ad/landscape.mp4', { cookie })).statusCode).toBe(404);
    expect((await get('/api/ad/portrait.mp4', { cookie })).statusCode).toBe(404);
  });

  it('present: never listed, not reachable by the library file route, announced per orientation', async () => {
    put('_ad');
    expect(listLibrary(h.dataDir)).toEqual([]);
    let lib = (await get('/api/library', { cookie })).json();
    expect(lib.items).toEqual([]);
    expect(lib.ad).toEqual({ landscape: { src: '/api/ad/landscape.mp4', durationMs: 20_000 }, portrait: null });
    put('_ad_v');
    lib = (await get('/api/library', { cookie })).json();
    expect(lib.ad.portrait).toEqual({ src: '/api/ad/portrait.mp4', durationMs: 20_000 });
    for (const slug of ['_ad', '_ad_v', '%5Fad']) {
      for (const f of ['video.mp4', 'manifest.json']) expect((await get(`/api/library/${slug}/${f}`, { cookie })).statusCode).toBe(404);
    }
    expect((await get('/api/ad/manifest.json', { cookie })).statusCode).toBe(404);
    expect((await get('/api/ad/..%2F_intro%2Fvideo.mp4', { cookie })).statusCode).toBe(404);
  });

  it('site session only: no cookie 401, admin cookie alone 401, site 200 / 206 / 416; routes not public', async () => {
    put('_ad');
    for (const r of ['/api/ad/landscape.mp4', '/api/ad/portrait.mp4']) expect(PUBLIC_ROUTES.has(r)).toBe(false);
    expect((await get('/api/ad/landscape.mp4')).statusCode).toBe(401);
    const adminOnly = (await adminLogin(h.app, cookie)).split('; ').find((c) => c.startsWith('ss_admin='))!;
    expect((await get('/api/ad/landscape.mp4', { cookie: adminOnly })).statusCode).toBe(401);
    const full = await get('/api/ad/landscape.mp4', { cookie });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.rawPayload.equals(VIDEO)).toBe(true);
    const part = await get('/api/ad/landscape.mp4', { cookie, range: 'bytes=10-19' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 10-19/${SIZE}`);
    expect(part.rawPayload.equals(VIDEO.subarray(10, 20))).toBe(true);
    expect((await get('/api/ad/landscape.mp4', { cookie, range: `bytes=${SIZE + 1}-` })).statusCode).toBe(416);
  });

  it('a symlinked video or a manifest of another kind is refused', async () => {
    put('_ad', 'ad', 'symlink');
    expect(getAd(h.dataDir, 'landscape')).toBeNull();
    expect((await get('/api/ad/landscape.mp4', { cookie })).statusCode).toBe(404);
    put('_ad_v', 'intro');
    expect(getAd(h.dataDir, 'portrait')).toBeNull();
    put('_intro', 'ad');
    expect((await get('/api/library', { cookie })).json().intro).toBeNull();
  });
});
