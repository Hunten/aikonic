import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listLibrary } from '@serial/core/media/library';
import { adminLogin, harness, login, type Harness } from './helpers';

/** PLAN-WATCH W1: library list + file route. */
let h: Harness;
let cookie: string;
const SIZE = 1000;
const VIDEO = Buffer.from(Array.from({ length: SIZE }, (_, i) => i % 251));
const TEXTS = { title: 'Raionul de noapte', meta: 'Trailer', episode: 'Episode 1', synopsis: 'A synopsis.' };

function manifest(slug: string) {
  return {
    version: 1,
    slug,
    kind: 'trailer',
    durationMs: 60_000,
    width: 1280,
    height: 720,
    size: SIZE,
    sha256: 'a'.repeat(64),
    importedAt: '2026-12-12T00:00:00.000Z',
    texts: { en: TEXTS, ro: { ...TEXTS, episode: 'Episodul 1' } },
  };
}

function item(slug: string, opts: { manifestSlug?: string; video?: 'file' | 'symlink' | 'none'; poster?: boolean; manifest?: boolean } = {}) {
  const dir = join(h.dataDir, 'library', slug);
  mkdirSync(dir, { recursive: true });
  if (opts.manifest !== false) writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest(opts.manifestSlug ?? slug)));
  const video = opts.video ?? 'file';
  if (video === 'file') writeFileSync(join(dir, 'video.mp4'), VIDEO);
  if (video === 'symlink') symlinkSync(join(h.dataDir, 'app.db'), join(dir, 'video.mp4'));
  if (opts.poster) writeFileSync(join(dir, 'poster.avif'), Buffer.from('poster-bytes'));
  return dir;
}

beforeEach(async () => {
  h = await harness({}, { startRunner: false });
  cookie = await login(h.app);
});
afterEach(async () => h.close());

const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers: { cookie, ...headers } });

describe('library', () => {
  it('missing data/library: empty list, never an error', async () => {
    expect(listLibrary(join(h.dataDir, 'nope'))).toEqual([]);
    const r = await get('/api/library');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ intro: null, ad: null, items: [] });
  });

  it('401 without a cookie and with the admin cookie only; site session 200 with CSP', async () => {
    item('raionul-de-noapte');
    const both = await adminLogin(h.app, cookie);
    const adminOnly = both.split('; ').filter((c) => c.startsWith('ss_admin=')).join('; ');
    for (const url of ['/api/library', '/api/library/raionul-de-noapte/video.mp4']) {
      expect((await h.app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
      const r = await h.app.inject({ method: 'GET', url, headers: { cookie: adminOnly } });
      expect(r.statusCode, url).toBe(401);
      expect(r.json().error.code).toBe('unauthorized');
    }
    const r = await get('/api/library/raionul-de-noapte/video.mp4');
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('video/mp4');
    expect(r.headers['cache-control']).toBe('private, max-age=3600');
    expect(r.headers['accept-ranges']).toBe('bytes');
    expect(r.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect(r.rawPayload.equals(VIDEO)).toBe(true);
  });

  it('lists valid items only; poster/backdrop flags', async () => {
    item('raionul-de-noapte', { poster: true });
    item('no-manifest', { manifest: false });
    item('mismatch', { manifestSlug: 'other-slug' });
    item('linked', { video: 'symlink' });
    item('no-video', { video: 'none' });
    item('Upper');
    const dir = join(h.dataDir, 'library', 'broken');
    mkdirSync(dir);
    writeFileSync(join(dir, 'manifest.json'), '{not json');
    writeFileSync(join(dir, 'video.mp4'), VIDEO);
    const r = await get('/api/library');
    expect(r.statusCode).toBe(200);
    const items = r.json().items as { slug: string; hasPoster: boolean; hasBackdrop: boolean }[];
    expect(items.map((i) => i.slug)).toEqual(['raionul-de-noapte']);
    expect(items[0]).toMatchObject({ kind: 'trailer', durationMs: 60_000, width: 1280, height: 720, hasPoster: true, hasBackdrop: false });
    expect(JSON.stringify(items)).not.toContain(h.dataDir); // no server path in the response
  });

  it('item without poster lists with hasPoster false; its poster is 404', async () => {
    item('plain');
    expect((await get('/api/library')).json().items[0]).toMatchObject({ slug: 'plain', hasPoster: false, hasBackdrop: false });
    expect((await get('/api/library/plain/poster.avif')).statusCode).toBe(404);
  });

  it('Range: one range 206, suffix and open ranges, 416, multi-range 200, HEAD', async () => {
    item('raionul-de-noapte');
    const url = '/api/library/raionul-de-noapte/video.mp4';
    const a = await get(url, { range: 'bytes=0-1' });
    expect(a.statusCode).toBe(206);
    expect(a.headers['content-range']).toBe(`bytes 0-1/${SIZE}`);
    expect(a.headers['content-length']).toBe('2');
    expect([...a.rawPayload]).toEqual([0, 1]);
    const s = await get(url, { range: 'bytes=-10' });
    expect(s.statusCode).toBe(206);
    expect(s.headers['content-range']).toBe(`bytes ${SIZE - 10}-${SIZE - 1}/${SIZE}`);
    expect(s.rawPayload.equals(VIDEO.subarray(SIZE - 10))).toBe(true);
    const o = await get(url, { range: 'bytes=500-' });
    expect(o.statusCode).toBe(206);
    expect(o.headers['content-range']).toBe(`bytes 500-${SIZE - 1}/${SIZE}`);
    expect(o.rawPayload.length).toBe(SIZE - 500);
    const u = await get(url, { range: `bytes=${SIZE}-` });
    expect(u.statusCode).toBe(416);
    expect(u.headers['content-range']).toBe(`bytes */${SIZE}`);
    const m = await get(url, { range: 'bytes=0-1,4-5' });
    expect(m.statusCode).toBe(200);
    expect(m.rawPayload.length).toBe(SIZE);
    const head = await h.app.inject({ method: 'HEAD', url, headers: { cookie } });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe(String(SIZE));
    expect(head.headers['accept-ranges']).toBe('bytes');
  });

  it('404 without the bytes for traversal, other names, unknown slugs, symlinks and invalid items', async () => {
    item('raionul-de-noapte');
    item('linked', { video: 'symlink' });
    item('no-manifest', { manifest: false });
    item('mismatch', { manifestSlug: 'other-slug' });
    writeFileSync(join(h.dataDir, 'library', 'raionul-de-noapte', 'notes.txt'), 'secret');
    const bad = [
      '/api/library/raionul-de-noapte/..%2f..%2fapp.db',
      '/api/library/raionul-de-noapte/%2e%2e',
      '/api/library/%2e%2e/video.mp4',
      '/api/library/..%2flibrary%2fraionul-de-noapte/video.mp4',
      '/api/library/raionul-de-noapte/manifest.json',
      '/api/library/raionul-de-noapte/notes.txt',
      '/api/library/raionul-de-noapte/VIDEO.MP4',
      '/api/library/raionul-de-noapte/video.mp4.tmp',
      '/api/library/Raionul-De-Noapte/video.mp4',
      '/api/library/unknown/video.mp4',
      '/api/library/linked/video.mp4',
      '/api/library/no-manifest/video.mp4',
      '/api/library/mismatch/video.mp4',
      '/api/library/other-slug/video.mp4',
      '/api/library/raionul-de-noapte/toString',
      '/api/library/raionul-de-noapte/__proto__',
    ];
    for (const url of bad) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(404);
      expect(r.rawPayload.includes(VIDEO.subarray(0, 50)), url).toBe(false);
      expect(r.body, url).not.toContain('secret');
    }
    // `/` inside the file segment does not match the two-segment route at all.
    const slash = await get('/api/library/raionul-de-noapte/x/video.mp4');
    expect(slash.statusCode).toBe(404);
  });
});
