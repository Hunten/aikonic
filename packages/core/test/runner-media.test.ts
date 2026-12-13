import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { listChunks } from '../src/db/repos/chunks';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { episodeEventsAfter } from '../src/db/repos/events';
import { listShotsOrdered } from '../src/db/repos/shots';
import { listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { createMediaKit, type MediaKit, type ProbeResult } from '../src/media/ffmpeg';
import { TEST_PROFILE } from '../src/media/profile';
import { createFfmpegMockExecutor, mockVoiceSec, spokenText } from '../src/providers/mock/media';
import { buildExecutor } from '../src/providers/registry';
import { cancelEpisode, confirmCost, deleteEpisode, retryShot } from '../src/runner/actions';
import { episodeDir } from '../src/runner/files';
import { Runner } from '../src/runner/runner';
import { loadFixtureScreenplay } from '../src/screenplay/fixtures';
import { createMockExecutor } from '../src/providers/mock/executor';
import { fakeClaude, happy } from './fake-claude';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * Phase 3 runner tests (PLAN-PHASE3 B, C). A fake MediaKit writes tiny files and answers ffprobe with scripted
 * durations; the "accept" block runs real ffmpeg at a small profile (skipped when ffmpeg is absent).
 */

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;

/** Fake kit: the output is the last argument; voice length = `d=` of the lavfi source unless `voiceMs` overrides. */
function fakeKit(voiceMs?: (sec: number) => number): MediaKit & { calls: string[][] } {
  const meta = new Map<string, { sec?: number; frames?: number; w?: number; h?: number }>();
  const calls: string[][] = [];
  return {
    calls,
    async runFfmpeg(args, opts) {
      if (opts?.signal?.aborted) throw new Error('aborted');
      calls.push(args);
      const out = args[args.length - 1]!;
      const d = /:d=([\d.]+)/.exec(args.join(' '));
      const fi = args.indexOf('-frames:v');
      const sc = /scale=(\d+):(\d+)/.exec(args.join(' '));
      meta.set(out, { sec: d ? Number(d[1]) : undefined, frames: fi >= 0 ? Number(args[fi + 1]) : undefined, w: sc ? Number(sc[1]) : undefined, h: sc ? Number(sc[2]) : undefined });
      writeFileSync(out, Buffer.alloc(188, 0x47));
    },
    async ffprobeJson(path): Promise<ProbeResult> {
      const m = meta.get(path) ?? meta.get(path.replace(/\.tmp$/, '') + '.tmp') ?? {};
      if (path.includes('final.ts')) {
        return {
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264', width: m.w, height: m.h, pix_fmt: 'yuv420p', r_frame_rate: '24/1', nb_read_packets: String(m.frames) },
            { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
          ],
          packets: [{ stream_index: 0, flags: 'K__' }],
        };
      }
      const sec = m.sec ?? 1;
      return { streams: [], format: { duration: String((voiceMs ? voiceMs(sec) : sec * 1000) / 1000) } };
    },
  };
}

let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];

function start(kit: MediaKit, over: Record<string, string> = {}): Runner {
  env = testEnv({ MOCK_STEP_MS: '1', ...over });
  const r = new Runner({ db, env, dataDir: tmp.dir, executor: createFfmpegMockExecutor(kit, env, { profile: TEST_PROFILE }), intervalMs: 20 });
  runners.push(r);
  r.start();
  return r;
}

async function until(pred: () => boolean, maxMs = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > maxMs) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const statusOf = (id: string) => getEpisode(db, id)!.status;
const playlist = (id: string) => {
  const p = join(episodeDir(tmp.dir, id), 'hls', 'playlist.m3u8');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};
const shots = (id: string) => listShotsOrdered(db, id);

async function startEpisode(kit: MediaKit, targetSec = 60, over: Record<string, string> = {}) {
  start(kit, over);
  const ep = createEpisode(db, sampleEpisodeInput(env, targetSec));
  runners[0]!.wake();
  await until(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
  confirmCost(db, env, tmp.dir, ep.id, true);
  runners[0]!.wake();
  return ep;
}

beforeEach(() => {
  tmp = tempDir();
  env = testEnv();
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

describe('C1 TIMING and SPLIT (fake kit)', () => {
  it('a two-sentence line that needs 11 s splits into 2 READY children in order; the episode completes', async () => {
    const line = 'Știu unde merge tramvaiul ăsta. Am așteptat patruzeci de ani să-l prind din nou.';
    // 11 s for the full line, 4 s for each half.
    const kit = fakeKit((sec) => (sec >= mockVoiceSec(line, 2.4) - 0.01 ? 11_000 : 4000));
    const ep = await startEpisode(kit);
    // The fixture's mockFail shot is this very line: its children drop mockFail, so nothing fails.
    await until(() => statusOf(ep.id) === 'COMPLETED');
    const all = shots(ep.id);
    // The 14-word narration of shot 2 has the same mock length, so it splits too (at a clause boundary).
    expect(all.filter((s) => s.parentShotId)).toHaveLength(4);
    const kids = all.filter((s) => s.parentShotId && s.kind === 'dialogue');
    expect(kids.map((k) => spokenText(k.spec))).toEqual(['Știu unde merge tramvaiul ăsta.', 'Am așteptat patruzeci de ani să-l prind din nou.']);
    expect(kids.map((k) => k.seq)).toEqual([5, 6]);
    expect(kids.every((k) => k.status === 'READY' && k.finalSec === 6 && k.spec.splitDepth === 1)).toBe(true);
    expect(kids[1]!.spec.framingNote).toBeTruthy();
    expect(all).toHaveLength(10);
    const events = episodeEventsAfter(db, ep.id, 0).filter((e) => e.type === 'shot.split');
    expect(events).toHaveLength(2);
    expect(existsSync(join(episodeDir(tmp.dir, ep.id), 'chunk_0', `shot_${kids[0]!.parentShotId}`))).toBe(false);
    expect(playlist(ep.id).match(/#EXTINF/g)).toHaveLength(10);
  });

  it('one long clause -> FAILED line_too_long (no claude, no split)', async () => {
    const kit = fakeKit((sec) => (sec > 5 ? 12_000 : sec * 1000));
    const ep = await startEpisode(kit, 60, { MOCK_TTS_WPS: '1' }); // narration/dialogue > 5 s of words become 12 s
    await until(() => shots(ep.id).some((s) => s.error?.startsWith('line_too_long')));
    const bad = shots(ep.id).filter((s) => s.error?.startsWith('line_too_long'));
    expect(bad.length).toBeGreaterThan(0);
    expect(bad.every((s) => s.status === 'FAILED')).toBe(true);
    expect(statusOf(ep.id)).toBe('GENERATING');
    cancelEpisode(db, ep.id);
  });
});

describe('C2 playlist and playable (fake kit)', () => {
  it('prefix stops at the first non-READY shot; no ENDLIST while generating; playable with the first segment; ENDLIST after COMPLETE', async () => {
    const kit = fakeKit();
    const ep = await startEpisode(kit);
    await until(() => shots(ep.id).some((s) => s.status === 'FAILED') && shots(ep.id).filter((s) => s.status === 'READY').length === 7);
    // Shot 4 (mockFail) blocks the prefix: shots 1-3 only.
    const text = playlist(ep.id);
    expect(text.match(/#EXTINF/g)).toHaveLength(3);
    expect(text).not.toContain('ENDLIST');
    const e = getEpisode(db, ep.id)!;
    expect(e.playable).toBe(true);
    const media = episodeEventsAfter(db, ep.id, 0).filter((x) => x.type === 'media.updated').map((x) => JSON.parse(x.payload));
    // TIMING picks the smallest 4/6/8 s clip per measured voice, so the expected length follows the shots' finalSec.
    const expectedMs = shots(ep.id).reduce((t, s) => t + (s.finalSec ?? s.plannedSec) * 1000, 0);
    expect(media.at(-1)).toMatchObject({ segments: 3, ended: false, expectedMs });
    // Playable is set with the FIRST ready segment (2026-12-12; was 15 s = after shot 2), never later.
    const evs = episodeEventsAfter(db, ep.id, 0);
    const playableAt = evs.findIndex((x) => x.type === 'episode.status' && JSON.parse(x.payload).playable === true);
    const firstSeg = evs.findIndex((x) => x.type === 'media.updated');
    const secondSeg = evs.findIndex((x) => x.type === 'media.updated' && JSON.parse(x.payload).segments >= 2);
    expect(playableAt).toBeGreaterThan(firstSeg);
    expect(JSON.parse(evs[firstSeg]!.payload).segments).toBe(1);
    expect(secondSeg === -1 || playableAt < secondSeg).toBe(true);

    // Restart mid-episode: a new runner rebuilds a byte-identical playlist from the DB.
    runners[0]!.stop();
    rmSync(join(episodeDir(tmp.dir, ep.id), 'hls', 'playlist.m3u8'));
    const r2 = new Runner({ db, env, dataDir: tmp.dir, executor: createFfmpegMockExecutor(kit, env, { profile: TEST_PROFILE }), intervalMs: 20 });
    runners.push(r2);
    r2.start();
    expect(playlist(ep.id)).toBe(text);

    retryShot(db, shots(ep.id).find((s) => s.status === 'FAILED')!.id);
    r2.wake();
    await until(() => statusOf(ep.id) === 'COMPLETED');
    await until(() => playlist(ep.id).includes('ENDLIST'));
    const final = playlist(ep.id);
    expect(final.startsWith(text)).toBe(true);
    expect(final.match(/#EXTINF/g)).toHaveLength(8);
    expect(listChunks(db, ep.id)[0]!.durationMs).toBe(shots(ep.id).reduce((t, s) => t + (s.finalSec ?? 0) * 1000, 0));
    // Segments were copied into hls/ with the allowed names only.
    expect(readdirSync(join(episodeDir(tmp.dir, ep.id), 'hls')).every((f) => f === 'playlist.m3u8' || /^seg-\d{5}-[0-9a-f]{8}\.ts$/.test(f))).toBe(true);
    // Delete removes hls/ and the shot files.
    deleteEpisode(db, tmp.dir, ep.id);
    expect(existsSync(episodeDir(tmp.dir, ep.id))).toBe(false);
  });

  it('CANCEL closes the playlist with ENDLIST; a DONE step whose file is missing runs again', async () => {
    const kit = fakeKit();
    const ep = await startEpisode(kit);
    await until(() => shots(ep.id).filter((s) => s.status === 'READY').length >= 2);
    // Remove a DONE VOICE output of a shot that has not reached TIMING yet is racy; instead check REDO on MIX of a
    // not-yet-ready shot is covered by the state test. Here: cancel.
    cancelEpisode(db, ep.id);
    await until(() => playlist(ep.id).includes('ENDLIST'));
    expect(statusOf(ep.id)).toBe('CANCELLED');
  });

  it('REDO: a DONE step with a missing output file runs again', async () => {
    const kit = fakeKit();
    const ep = await startEpisode(kit);
    await until(() => statusOf(ep.id) === 'GENERATING' && shots(ep.id).some((s) => s.status === 'FAILED'));
    const failed = shots(ep.id).find((s) => s.status === 'FAILED')!;
    const voice = listStepsByEpisode(db, ep.id).find((s) => s.shotId === failed.id && s.step === 'START_FRAME')!;
    expect(voice.status).toBe('DONE');
    rmSync(voice.outputPath!);
    const before = kit.calls.length;
    retryShot(db, failed.id); // back through IMAGES: the lost start frame is rendered again
    runners[0]!.wake();
    await until(() => statusOf(ep.id) === 'COMPLETED');
    expect(existsSync(voice.outputPath!)).toBe(true);
    expect(kit.calls.length).toBeGreaterThan(before);
  });
});

describe('B accept (real ffmpeg, small profile)', () => {
  it.skipIf(!HAS_FFMPEG)('a 1-minute mock episode renders, every segment has the profile; the bed ducks >= 3 dB under the voice', async () => {
    const kit = createMediaKit({ concurrency: 2 });
    // MOCK_TTS_WPS=1.5 makes the long lines need more than 7.3 s: real splits (the mockFail shot splits too).
    const ep = await startEpisode(kit, 60, { CONCURRENCY_AUDIO: '2', CONCURRENCY_IMAGES: '2', CONCURRENCY_VIDEOS: '2', MOCK_TTS_WPS: '1.5' });
    await until(() => statusOf(ep.id) === 'COMPLETED' || shots(ep.id).some((s) => s.status === 'FAILED'), 90_000);
    expect(shots(ep.id).filter((s) => s.status === 'FAILED').map((s) => s.error)).toEqual([]);
    expect(statusOf(ep.id)).toBe('COMPLETED');
    expect(shots(ep.id).some((s) => s.parentShotId)).toBe(true);
    await until(() => playlist(ep.id).includes('ENDLIST'));
    const dir = join(episodeDir(tmp.dir, ep.id), 'hls');
    // ffmpeg reads the whole playlist without error; total = sum of finalSec.
    const total = spawnSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, 'playlist.m3u8')], { encoding: 'utf8' });
    const sum = shots(ep.id).reduce((t, s) => t + (s.finalSec ?? 0), 0);
    expect(Math.abs(Number(total.stdout.trim()) - sum)).toBeLessThan(0.5);
    // A dialogue shot: profile, frames, keyframe at 0.
    const dlg = shots(ep.id).find((s) => s.kind === 'dialogue')!;
    const seg = readdirSync(dir).find((f) => f.endsWith(`${dlg.id.replace(/-/g, '').slice(0, 8)}.ts`))!;
    const probe = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-of', 'json', '-count_packets', '-show_streams', join(dir, seg)], { encoding: 'utf8' }).stdout);
    const v = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'video');
    const a = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio');
    expect(v).toMatchObject({ codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuv420p', r_frame_rate: '24/1' });
    expect(Number(v.nb_read_packets)).toBe(dlg.finalSec! * 24);
    expect(a).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });

    // Ducking: the silent shot 1 has a musicCue (bed alone); measure 110 Hz with and without voice on a mixed file.
    const withVoiceDir = join(tmp.dir, 'duck');
    const { mixShot } = await import('../src/media/mix');
    const shot1Dir = join(episodeDir(tmp.dir, ep.id), 'chunk_0', `shot_${shots(ep.id)[1]!.id}`); // narration shot: voice + video
    const { mkdirSync } = await import('node:fs');
    mkdirSync(withVoiceDir);
    const both = join(withVoiceDir, 'both.ts');
    const bed = join(withVoiceDir, 'bed.ts');
    await mixShot(kit, { video: join(shot1Dir, 'video.mp4'), voice: join(shot1Dir, 'voice.wav'), music: { intensity: 1 }, finalSec: 10, profile: TEST_PROFILE, out: both });
    await mixShot(kit, { video: join(shot1Dir, 'video.mp4'), music: { intensity: 1 }, finalSec: 10, profile: TEST_PROFILE, out: bed });
    const level = (f: string) => {
      // 1-4 s: voice is speaking there (lead-in 0.3 s); band-pass around the 110 Hz bed.
      const r = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-ss', '1', '-t', '3', '-i', f, '-af', 'bandpass=f=110:width_type=h:w=30,bandpass=f=110:width_type=h:w=30,bandpass=f=110:width_type=h:w=30,volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
      return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)![1]);
    };
    expect(level(bed) - level(both)).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it('hybrid with the fake spawner: only screenplay calls are spawned; media render through the kit; ENDLIST', async () => {
    const hybrid = testEnv({ PROVIDER_MODE: 'hybrid', MOCK_STEP_MS: '1', CONCURRENCY_AUDIO: '4', CONCURRENCY_IMAGES: '4', CONCURRENCY_VIDEOS: '4' });
    env = hybrid;
    const fake = fakeClaude(happy(60));
    const kit = fakeKit();
    const ex = buildExecutor(hybrid, { kit, spawner: fake.spawner });
    expect(ex.rendersMedia).toBe(true);
    expect(ex.provider).toBe('claude-cli+mock');
    expect(buildExecutor(hybrid, { spawner: fake.spawner }).rendersMedia).toBeFalsy(); // no kit -> file-less
    const r = new Runner({ db, env: hybrid, dataDir: tmp.dir, executor: ex, intervalMs: 10 });
    runners.push(r);
    r.start();
    const ep = createEpisode(db, sampleEpisodeInput(hybrid, 60));
    r.wake();
    await until(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, hybrid, tmp.dir, ep.id, true);
    r.wake();
    await until(() => shots(ep.id).some((s) => s.status === 'FAILED') || statusOf(ep.id) === 'COMPLETED');
    const failed = shots(ep.id).find((s) => s.status === 'FAILED');
    if (failed) retryShot(db, failed.id);
    r.wake();
    await until(() => statusOf(ep.id) === 'COMPLETED');
    await until(() => playlist(ep.id).includes('ENDLIST'));
    // One trailer call; nothing else started `claude`.
    expect(fake.pCalls().map((c) => c.kind)).toEqual(['trailer']);
    expect(kit.calls.length).toBeGreaterThan(20);
  });
});

describe('C2 more', () => {
  it('10-minute fixture: segments follow chunk order and the prefix stops at a chunk boundary', async () => {
    const kit = fakeKit();
    const ep = await startEpisode(kit, 600, { CONCURRENCY_AUDIO: '4', CONCURRENCY_IMAGES: '4', CONCURRENCY_VIDEOS: '4' });
    // Chunk 1 waits for chunk 0 (strict chunk order); stop once chunk 0 is READY and chunk 1 has started.
    await until(() => listChunks(db, ep.id)[0]!.status === 'READY' && shots(ep.id).some((s) => s.chunkIdx === 1 && s.status === 'READY'), 60_000);
    runners[0]!.stop();
    const all = shots(ep.id);
    const firstNotReady = all.findIndex((s) => s.status !== 'READY');
    const text = playlist(ep.id);
    const files = [...text.matchAll(/^seg-(\d{5})-([0-9a-f]{8})\.ts$/gm)];
    expect(files.length).toBe(firstNotReady);
    files.forEach((m, i) => {
      expect(Number(m[1])).toBe(i);
      expect(m[2]).toBe(all[i]!.id.replace(/-/g, '').slice(0, 8));
    });
    expect(all.slice(0, firstNotReady).some((s) => s.chunkIdx === 1)).toBe(true);
    cancelEpisode(db, ep.id);
  }, 90_000);

  it('an episode made by the file-less mock gets no playlist when a media runner starts later', async () => {
    env = testEnv({ MOCK_STEP_MS: '1', CONCURRENCY_AUDIO: '4', CONCURRENCY_IMAGES: '4', CONCURRENCY_VIDEOS: '4' });
    const old = new Runner({ db, env, dataDir: tmp.dir, executor: createMockExecutor(1), intervalMs: 10 });
    runners.push(old);
    old.start();
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    old.wake();
    await until(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, env, tmp.dir, ep.id, true);
    old.wake();
    await until(() => shots(ep.id).some((s) => s.status === 'FAILED'));
    retryShot(db, shots(ep.id).find((s) => s.status === 'FAILED')!.id);
    old.wake();
    await until(() => statusOf(ep.id) === 'COMPLETED');
    old.stop();
    const r = new Runner({ db, env, dataDir: tmp.dir, executor: createFfmpegMockExecutor(fakeKit(), env, { profile: TEST_PROFILE }), intervalMs: 10 });
    runners.push(r);
    r.start();
    expect(existsSync(join(episodeDir(tmp.dir, ep.id), 'hls', 'playlist.m3u8'))).toBe(false);
    expect(episodeEventsAfter(db, ep.id, 0).some((e) => e.type === 'media.updated')).toBe(false);
  });
});
