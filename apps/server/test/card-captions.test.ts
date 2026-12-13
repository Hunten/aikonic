import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEpisode, getEpisode } from '@serial/core/db/repos/episodes';
import { createMediaKit } from '@serial/core/media/ffmpeg';
import { readPlaylistState } from '@serial/core/media/hls';
import { TEST_PROFILE } from '@serial/core/media/profile';
import { CUE_MAX_CHARS, splitCue } from '@serial/core/media/segments';
import { createFfmpegMockExecutor } from '@serial/core/providers/mock/media';
import { qualityProfileFromEnv } from '@serial/core/quality';
import { episodeDir } from '@serial/core/runner/files';
import { stripTags } from '@serial/core/screenplay/rules';
import type { Screenplay } from '@serial/core/screenplay/schema';
import { adminLogin, harness, JSON_HEADERS, login, waitFor, type Harness } from './helpers';

/**
 * Owner requirements 2026-12-12 (after the first real film):
 * 3. captions from the spoken lines, timed to the real segment durations; a site session receives ONLY the spoken
 *    words and their times (no speaker, prompt or shot data);
 * 4. every generated episode has a card picture (first good start frame, else a frame of the first segment), shown
 *    while it is generating, served only to a site session.
 * Mock media rendered with the real ffmpeg (nothing paid, no claude).
 */
let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
const brief = { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' };
type Cue = { startMs: number; endMs: number; text: string };

async function filmWithSegments(n: number) {
  h = await harness({ COST_CONFIRM: 'auto', MOCK_STEP_MS: '1' }, { executor: (env) => createFfmpegMockExecutor(createMediaKit({ concurrency: 4 }), env, { profile: TEST_PROFILE }) });
  const cookie = await login(h.app);
  const res = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
  expect(res.statusCode).toBe(201);
  const id = (res.json() as { episode: { id: string } }).episode.id;
  await waitFor(() => readPlaylistState(episodeDir(h!.dataDir, id)).segments >= n, 60_000);
  return { cookie, id };
}

describe('captions (site session: spoken words and times only)', () => {
  it('timed to the real segments, voice tags removed, nothing else of the screenplay', async () => {
    const { cookie, id } = await filmWithSegments(3);
    const r = await h!.app.inject({ method: 'GET', url: `/api/episodes/${id}`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { captions: Cue[]; media: { segments: number; availableMs: number } };
    const sp = JSON.parse(readFileSync(join(episodeDir(h!.dataDir, id), 'screenplay.json'), 'utf8')) as Screenplay;
    const shots = sp.chunks.flatMap((c) => c.shots);
    const spoken = shots.map((s) => (s.kind === 'dialogue' ? s.dialogue[0]?.line : s.kind === 'narration' ? s.narration : undefined)).filter((x): x is string => !!x);
    expect(body.captions.length).toBeGreaterThan(0);
    for (const c of body.captions) {
      expect(Object.keys(c).sort()).toEqual(['endMs', 'startMs', 'text']);
      expect(c.endMs).toBeGreaterThan(c.startMs);
      expect(c.endMs).toBeLessThanOrEqual(body.media.availableMs);
      expect(c.text).not.toMatch(/\[|\]/);
      expect(spoken.some((l) => stripTags(l).replace(/\s+/g, ' ').includes(c.text))).toBe(true);
    }
    // Cues start in order, inside the segment of their shot: the second shot (narration) starts after segment 1 +
    // the voice lead-in.
    const ms = body.captions.map((c) => c.startMs);
    expect([...ms].sort((a, b) => a - b)).toEqual(ms);
    const playlist = readFileSync(join(episodeDir(h!.dataDir, id), 'hls', 'playlist.m3u8'), 'utf8');
    const seg1 = Math.round(Number(/#EXTINF:([\d.]+),/.exec(playlist)![1]) * 1000);
    if (shots[0]!.kind === 'silent' && shots[1]!.kind !== 'silent') expect(body.captions[0]!.startMs).toBe(seg1 + 300);
    // Nothing else of the screenplay reaches the site session.
    const text = r.body;
    for (const s of shots) {
      for (const secret of [s.startFramePrompt, s.videoMotionPrompt, s.sfxCue, s.sceneLocation]) if (secret && secret.length > 12) expect(text).not.toContain(secret);
    }
    for (const c of sp.characters) expect(text).not.toContain(c.visualDescription);
    expect(text).not.toMatch(/characterId|speaker|startFramePrompt/);
  }, 90_000);

  it('long lines are split into readable cues, timed in proportion', () => {
    const line = 'Nu e grevă, e sabotaj, și o să aflăm cine a stricat fiecare jucărie din atelier înainte de Crăciun, chiar în noaptea asta.';
    const cues = splitCue(line, 1000, 7000);
    expect(cues.length).toBeGreaterThan(1);
    expect(cues.every((c) => c.text.length <= CUE_MAX_CHARS)).toBe(true);
    expect(cues.map((c) => c.text).join(' ')).toBe(line);
    expect(cues[0]!.startMs).toBe(1000);
    expect(cues.at(-1)!.endMs).toBe(7000);
  });
});

describe('card picture (site session only)', () => {
  it('from the first good start frame, while generating; 401 without the site cookie; listed with the episode', async () => {
    const { cookie, id } = await filmWithSegments(1);
    const detail = (await h!.app.inject({ method: 'GET', url: `/api/episodes/${id}`, headers: { cookie } })).json() as { episode: { card: string | null; status: string } };
    expect(detail.episode.card).toMatch(new RegExp(`^/api/media/${id}/card\\.avif\\?v=f[0-9a-f]{12}$`));
    const list = (await h!.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie } })).json() as { episodes: { id: string; card: string | null }[] };
    expect(list.episodes.find((e) => e.id === id)!.card).toBe(detail.episode.card);
    const url = detail.episode.card!;
    expect((await h!.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const both = await adminLogin(h!.app, cookie);
    const adminOnly = both.split('; ').filter((c) => c.startsWith('ss_admin=')).join('; ');
    expect((await h!.app.inject({ method: 'GET', url, headers: { cookie: adminOnly } })).statusCode).toBe(401);
    const r = await h!.app.inject({ method: 'GET', url, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/avif');
    expect(r.rawPayload.subarray(4, 12).toString('latin1')).toBe('ftypavif');
    expect(r.rawPayload.length).toBeLessThan(200_000);
    expect(existsSync(join(episodeDir(h!.dataDir, id), 'card.avif'))).toBe(true); // inside the episode folder
    expect(['GENERATING', 'COMPLETED'].includes(getEpisode(h!.db, id)!.status)).toBe(true);
  }, 90_000);

  it('no start frame: a frame of the first segment; no source at all: no card (404)', async () => {
    const { cookie, id } = await filmWithSegments(1);
    const mk = () =>
      createEpisode(h!.db, { prompt: 'Un far care trimite scrisori în viitor', genre: 'drama', visualStyle: 'neo-noir', language: 'ro', aspect: '16:9', targetSec: 60, qualityProfile: qualityProfileFromEnv(h!.env) }).id;
    const other = mk();
    mkdirSync(join(episodeDir(h!.dataDir, other)), { recursive: true });
    cpSync(join(episodeDir(h!.dataDir, id), 'hls'), join(episodeDir(h!.dataDir, other), 'hls'), { recursive: true });
    const d = (await h!.app.inject({ method: 'GET', url: `/api/episodes/${other}`, headers: { cookie } })).json() as { episode: { card: string | null } };
    expect(d.episode.card).toMatch(/\?v=s[0-9a-f]+$/);
    const r = await h!.app.inject({ method: 'GET', url: d.episode.card!, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload.subarray(4, 12).toString('latin1')).toBe('ftypavif');
    const none = mk();
    const n = (await h!.app.inject({ method: 'GET', url: `/api/episodes/${none}`, headers: { cookie } })).json() as { episode: { card: string | null } };
    expect(n.episode.card).toBeNull();
    expect((await h!.app.inject({ method: 'GET', url: `/api/media/${none}/card.avif`, headers: { cookie } })).statusCode).toBe(404);
    expect((await h!.app.inject({ method: 'GET', url: `/api/media/not-a-uuid/card.avif`, headers: { cookie } })).statusCode).toBe(404);
  }, 90_000);
});
