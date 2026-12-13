import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { episodeEventsAfter } from '../src/db/repos/events';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { listShotsOrdered } from '../src/db/repos/shots';
import { listStepsByEpisode } from '../src/db/repos/steps';
import { buildExecutor } from '../src/providers/registry';
import { FRONT_SHOTS, Runner } from '../src/runner/runner';
import { fakeMcpKit, fakeMcpWorld } from './fake-mcp';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * Owner requirement 2026-12-12 (after the first real film): the film starts with its first ready segment, so the
 * scheduler gives the earliest shots priority. Later shots may not take the slots reserved for the front shots: with 3
 * video slots, the silent later shots (no voice, no character image) used to fill all three at once, and shot 2 (voice
 * + character image first) then waited for a whole later clip before its own video could start.
 * Fake `claude` + fake Magnific; nothing real is spawned or paid.
 */

let tmp: ReturnType<typeof tempDir>;
let db: Db;
const runners: Runner[] = [];
const LIVE = { PROVIDER_MODE: 'live', COST_CONFIRM: 'auto', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' } as const;

beforeEach(() => {
  tmp = tempDir('serial-front-');
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

describe('scheduler: the earliest shots first', () => {
  it('a later shot never takes the video slot the second shot needs; the second segment is not held up by later clips', async () => {
    // Videos are slow, voices fast: shot 2 (narration with a character) reaches its video stage long before any
    // early video finishes. Shots 1, 5 and 8 are silent with nobody in frame: ready for video at once.
    const world = fakeMcpWorld({ delays: { video: 600, voice: 40, image: 30, sfx: 20, lipsync: 30 } });
    const env = testEnv({ ...LIVE, CONCURRENCY_VIDEOS: '3' });
    const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit: fakeMcpKit(), batchWindowMs: 15, backoffMs: 5 });
    const ep = createEpisode(db, sampleEpisodeInput(testEnv({ ...LIVE }), 60));
    const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
    runners.push(runner);
    runner.start();
    const end = Date.now() + 40_000;
    while (getEpisode(db, ep.id)!.status !== 'COMPLETED') {
      if (Date.now() > end) throw new Error('film did not complete');
      await new Promise((r) => setTimeout(r, 5));
    }
    const shots = listShotsOrdered(db, ep.id);
    const video = (seq: number) => listStepsByEpisode(db, ep.id).find((s) => s.step === 'VIDEO' && s.shotId === shots.find((x) => x.seq === seq)!.id)!;
    expect(FRONT_SHOTS).toBe(2);
    expect(shots[0]!.kind).toBe('silent');
    expect(shots[1]!.kind).toBe('narration');
    expect(shots.at(-1)!.kind).toBe('silent');
    // Pre-fix: the silent later shots filled all three video slots at once and shot 2's video, ready long before,
    // waited ~600 ms (a whole later clip) for a free slot. The invariant (REVIEW-PIPELINE re-check 4, not the order of
    // shot 2 against one particular later shot: under load a different silent shot may take the one free slot): shot
    // 2's video starts within a few runner passes of its own prerequisites, far less than one clip.
    const all = listStepsByEpisode(db, ep.id);
    const v2 = video(2);
    const v2Start = Date.parse(v2.startedAt!);
    const ready2 = Math.max(
      ...all.filter((s) => s.shotId === v2.shotId && s.step !== 'VIDEO' && s.finishedAt && Date.parse(s.finishedAt) <= v2Start).map((s) => Date.parse(s.finishedAt!)),
    );
    expect(Number.isFinite(ready2)).toBe(true); // shot 2 had prerequisites (voice, images) before its video
    expect(v2Start - ready2).toBeLessThan(300); // half a clip: pre-fix this gap was a whole later clip (~600 ms)
    // Playable with the first segment.
    const evs = episodeEventsAfter(db, ep.id, 0);
    const playable = evs.findIndex((x) => x.type === 'episode.status' && JSON.parse(x.payload).playable === true);
    const second = evs.findIndex((x) => x.type === 'media.updated' && JSON.parse(x.payload).segments >= 2);
    expect(playable).toBeGreaterThan(-1);
    expect(playable).toBeLessThan(second);
  }, 45_000);
  it('slots are held back only while the front shots still need them: later shots then use every audio slot', async () => {
    // 2 audio slots. The front shots finish their voices/SFX quickly; the later shots' audio must then run two at a time
    // (a fixed reserve would have kept them to one for the whole film: DECISIONS "paralelism maxim").
    const world = fakeMcpWorld({ delays: { video: 300, voice: 150, image: 20, sfx: 150, lipsync: 20 } });
    const env = testEnv({ ...LIVE, CONCURRENCY_AUDIO: '2' });
    const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit: fakeMcpKit(), batchWindowMs: 15, backoffMs: 5 });
    const ep = createEpisode(db, sampleEpisodeInput(testEnv({ ...LIVE }), 60));
    const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
    runners.push(runner);
    runner.start();
    const end = Date.now() + 40_000;
    while (getEpisode(db, ep.id)!.status !== 'COMPLETED') {
      if (Date.now() > end) throw new Error('film did not complete');
      await new Promise((r) => setTimeout(r, 5));
    }
    const seq = new Map(listShotsOrdered(db, ep.id).map((s) => [s.id, s.seq]));
    const all = listStepsByEpisode(db, ep.id);
    const readyAt = new Map(all.filter((s) => s.step === 'MIX' && s.finishedAt).map((s) => [seq.get(s.shotId ?? '')!, Date.parse(s.finishedAt!)]));
    const n = seq.size;
    /** The front shots at time t: the first FRONT_SHOTS shots not yet ready. */
    const frontAt = (t: number) => [...Array(n).keys()].map((i) => i + 1).filter((q) => (readyAt.get(q) ?? Infinity) > t).slice(0, FRONT_SHOTS);
    const audio = all
      .filter((s) => (s.step === 'VOICE' || s.step === 'SFX') && s.startedAt && s.finishedAt)
      .map((s) => ({ q: seq.get(s.shotId ?? '')!, a: Date.parse(s.startedAt!), b: Date.parse(s.finishedAt!) }));
    // Two audio steps of LATER shots running at once: impossible with a fixed reserve of one slot out of two.
    const overlap = audio.some((x, i) =>
      audio.some((y, j) => {
        if (i === j || !(x.a < y.b && y.a < x.b)) return false;
        const front = frontAt(Math.max(x.a, y.a));
        return !front.includes(x.q) && !front.includes(y.q);
      }),
    );
    expect(overlap).toBe(true);
  }, 45_000);
});
