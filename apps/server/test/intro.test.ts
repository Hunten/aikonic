import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getIntro, listLibrary } from '@serial/core/media/library';
import { adminLogin, harness, login, type Harness } from './helpers';

/** Owner requirement 2026-12-12: the AIKONIC intro, hidden from every list, served to a site session only. */
let h: Harness;
let cookie: string;
const SIZE = 2000;
const VIDEO = Buffer.from(Array.from({ length: SIZE }, (_, i) => (i * 7) % 253));
const TEXTS = { title: 'Intro', meta: 'Intro', episode: 'Intro', synopsis: '' };

function manifest(slug: string, kind: string) {
  return { version: 1, slug, kind, durationMs: 24_000, width: 1280, height: 720, size: SIZE, sha256: 'b'.repeat(64), importedAt: '2026-12-12T00:00:00.000Z', texts: { en: TEXTS, ro: TEXTS } };
}

function intro(opts: { kind?: string; video?: 'file' | 'symlink' } = {}) {
  const dir = join(h.dataDir, 'library', '_intro');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest('_intro', opts.kind ?? 'intro')));
  if ((opts.video ?? 'file') === 'file') writeFileSync(join(dir, 'video.mp4'), VIDEO);
  else symlinkSync(join(h.dataDir, 'app.db'), join(dir, 'video.mp4'));
}

beforeEach(async () => {
  h = await harness({}, { startRunner: false });
  cookie = await login(h.app);
});
afterEach(async () => h.close());

const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers });

describe('intro', () => {
  it('absent: /api/library says intro null, the video route 404', async () => {
    expect((await get('/api/library', { cookie })).json().intro).toBeNull();
    expect((await get('/api/intro/video.mp4', { cookie })).statusCode).toBe(404);
  });

  it('present: never listed, not reachable by the library file route, announced as intro', async () => {
    intro();
    expect(listLibrary(h.dataDir)).toEqual([]);
    const lib = (await get('/api/library', { cookie })).json();
    expect(lib.items).toEqual([]);
    expect(lib.intro).toEqual({ src: '/api/intro/video.mp4', durationMs: 24_000 });
    for (const f of ['video.mp4', 'manifest.json']) {
      expect((await get(`/api/library/_intro/${f}`, { cookie })).statusCode).toBe(404);
      expect((await get(`/api/library/%5Fintro/${f}`, { cookie })).statusCode).toBe(404);
    }
    expect((await get('/api/intro/manifest.json', { cookie })).statusCode).toBe(404);
  });

  it('served only to a site session: no cookie 401, admin cookie alone 401, site 200/206/416', async () => {
    intro();
    expect((await get('/api/intro/video.mp4')).statusCode).toBe(401);
    const both = await adminLogin(h.app, cookie);
    const adminOnly = both.split('; ').find((c) => c.startsWith('ss_admin='))!;
    expect((await get('/api/intro/video.mp4', { cookie: adminOnly })).statusCode).toBe(401);
    const full = await get('/api/intro/video.mp4', { cookie });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.rawPayload.equals(VIDEO)).toBe(true);
    const part = await get('/api/intro/video.mp4', { cookie, range: 'bytes=100-199' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${SIZE}`);
    expect(part.rawPayload.equals(VIDEO.subarray(100, 200))).toBe(true);
    expect((await get('/api/intro/video.mp4', { cookie, range: `bytes=${SIZE + 5}-` })).statusCode).toBe(416);
  });

  it('a symlinked video or a non-intro manifest in _intro is refused', async () => {
    intro({ video: 'symlink' });
    expect(getIntro(h.dataDir)).toBeNull();
    expect((await get('/api/intro/video.mp4', { cookie })).statusCode).toBe(404);
  });

  it('a manifest of another kind in _intro is not an intro', async () => {
    intro({ kind: 'trailer' });
    expect(getIntro(h.dataDir)).toBeNull();
    expect(listLibrary(h.dataDir)).toEqual([]);
  });
});
