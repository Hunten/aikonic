import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEpisode } from '@serial/core/db/repos/episodes';
import { qualityProfileFromEnv } from '@serial/core/quality';
import { episodeDir } from '@serial/core/runner/files';
import { parseRange } from '../src/http/routes/media';
import { adminLogin, harness, login, type Harness } from './helpers';

/** PLAN-PHASE3 D: the HLS media route. */
let h: Harness;
let cookie: string;
let id: string;
const SEG = 'seg-00000-0a1b2c3d.ts';

beforeEach(async () => {
  h = await harness({}, { startRunner: false });
  cookie = await login(h.app);
  id = createEpisode(h.db, {
    prompt: 'Un tramvai care merge în trecut',
    genre: 'sci-fi',
    visualStyle: 'cinematic-35mm',
    language: 'ro',
    aspect: '16:9',
    targetSec: 60,
    qualityProfile: qualityProfileFromEnv(h.env),
  }).id;
  const dir = join(episodeDir(h.dataDir, id), 'hls');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'playlist.m3u8'), '#EXTM3U\n');
  writeFileSync(join(dir, 'playlist.m3u8.tmp'), '#EXTM3U\n');
  const seg = Buffer.alloc(188 * 4, 0x11);
  for (let i = 0; i < 4; i++) seg[i * 188] = 0x47;
  writeFileSync(join(dir, SEG), seg);
  writeFileSync(join(episodeDir(h.dataDir, id), 'screenplay.json'), '{}');
  symlinkSync(join(h.dataDir, 'app.db'), join(dir, 'seg-00001-deadbeef.ts'));
});
afterEach(async () => h.close());

const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers: { cookie, ...headers } });

describe('GET /api/media/:episodeId/hls/:file', () => {
  it('401 without a cookie and with the admin cookie only', async () => {
    const url = `/api/media/${id}/hls/playlist.m3u8`;
    expect((await h.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const both = await adminLogin(h.app, cookie);
    const adminOnly = both.split('; ').filter((c) => c.startsWith('ss_admin=')).join('; ');
    expect(adminOnly).toMatch(/^ss_admin=/);
    const r = await h.app.inject({ method: 'GET', url, headers: { cookie: adminOnly } });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('unauthorized');
  });

  it('404 for traversal, tmp files, other files, unknown episodes and symlinks', async () => {
    const bad = [
      `/api/media/${id}/hls/..%2f..%2fapp.db`,
      `/api/media/${id}/hls/%2e%2e/screenplay.json`,
      `/api/media/${id}/hls/..%2fscreenplay.json`,
      `/api/media/${id}/hls/playlist.m3u8.tmp`,
      `/api/media/${id}/hls/final.ts`,
      `/api/media/00000000-0000-4000-8000-000000000000/hls/playlist.m3u8`,
      `/api/media/not-a-uuid/hls/playlist.m3u8`,
      `/api/media/${id}/hls/seg-00001-deadbeef.ts`,
      `/api/media/${id}/hls/seg-00009-0a1b2c3d.ts`,
    ];
    for (const url of bad) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(404);
      expect(r.headers['content-type'], url).toMatch(/json/);
    }
  });

  it('200 playlist with no-store and the security headers; segments are immutable', async () => {
    const r = await get(`/api/media/${id}/hls/playlist.m3u8`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-security-policy']).toMatch(/default-src 'self'; script-src 'self';/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.body).toBe('#EXTM3U\n');
    const s = await get(`/api/media/${id}/hls/${SEG}`);
    expect(s.statusCode).toBe(200);
    expect(s.headers['content-type']).toBe('video/mp2t');
    expect(s.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(s.headers['accept-ranges']).toBe('bytes');
    expect(s.rawPayload.length).toBe(752);
    const head = await h.app.inject({ method: 'HEAD', url: `/api/media/${id}/hls/${SEG}`, headers: { cookie } });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('752');
  });

  it('Range: 206 for one range, 416 when unsatisfiable, 200 for multi-range', async () => {
    const r = await get(`/api/media/${id}/hls/${SEG}`, { range: 'bytes=0-187' });
    expect(r.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 0-187/752');
    expect(r.rawPayload.length).toBe(188);
    expect(r.rawPayload[0]).toBe(0x47);
    const u = await get(`/api/media/${id}/hls/${SEG}`, { range: 'bytes=999999999-' });
    expect(u.statusCode).toBe(416);
    expect(u.headers['content-range']).toBe('bytes */752');
    const m = await get(`/api/media/${id}/hls/${SEG}`, { range: 'bytes=0-1,4-5' });
    expect(m.statusCode).toBe(200);
    expect(parseRange('bytes=-188', 752)).toEqual({ start: 564, end: 751 });
    expect(parseRange('bytes=10-', 752)).toEqual({ start: 10, end: 751 });
  });

  it('episode detail carries media and seq', async () => {
    const r = await get(`/api/episodes/${id}`);
    expect(r.json().media).toEqual({ availableMs: 0, segments: 0, ended: false, expectedMs: 0, thresholdMs: 1 }); // the first ready segment (2026-12-12)
  });
});
