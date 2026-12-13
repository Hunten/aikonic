import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { listChunks } from '../src/db/repos/chunks';
import { applyEpisodeEvent, createEpisode, getEpisode } from '../src/db/repos/episodes';
import { episodeEventsAfter, toAppEvent } from '../src/db/repos/events';
import { listShotsByEpisode } from '../src/db/repos/shots';
import { countSteps, listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { createMockExecutor } from '../src/providers/mock/executor';
import { confirmCost, pauseEpisode, resumeEpisode, retryShot } from '../src/runner/actions';
import { acquireLock, LockHeldError, lockPath, readLock } from '../src/runner/lock';
import { Runner } from '../src/runner/runner';
import { loadFixtureScreenplay } from '../src/screenplay/fixtures';
import { ScreenplaySchema } from '../src/screenplay/schema';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

const DEAD_PID = 999_999;
let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];

function makeRunner(): Runner {
  const r = new Runner({ db, env, dataDir: tmp.dir, executor: createMockExecutor(env.MOCK_STEP_MS) });
  runners.push(r);
  return r;
}

async function runUntil(pred: () => boolean, maxMs = 60_000, stepMs = 5): Promise<void> {
  for (let t = 0; t < maxMs; t += stepMs) {
    if (pred()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!pred()) throw new Error('condition not reached');
}

/** Expected step rows: dialogue 6 (VOICE START_FRAME VIDEO LIPSYNC QA MIX), narration 5, silent 4, + SCREENPLAY. */
function expectedSteps(targetSec: number): number {
  const sp = loadFixtureScreenplay(targetSec);
  const per = { dialogue: 6, narration: 5, silent: 4 } as const;
  return 1 + sp.chunks.flatMap((c) => c.shots).reduce((n, s) => n + per[s.kind], 0);
}

const statusOf = (id: string) => getEpisode(db, id)!.status;

beforeEach(() => {
  vi.useFakeTimers();
  tmp = tempDir();
  env = testEnv({ MOCK_STEP_MS: '20' });
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  vi.useRealTimers();
  db.close();
  tmp.cleanup();
});

describe('fixtures', () => {
  it('both fixtures pass the screenplay schema', () => {
    const one = loadFixtureScreenplay(60);
    const ten = loadFixtureScreenplay(600);
    expect(one.chunks).toHaveLength(1);
    expect(one.chunks[0]!.shots).toHaveLength(8);
    expect(new Set(one.chunks[0]!.shots.map((s) => s.kind))).toEqual(new Set(['dialogue', 'narration', 'silent']));
    expect(one.chunks[0]!.shots.reduce((t, s) => t + s.durationSec, 0)).toBe(60);
    expect(ten.chunks).toHaveLength(5);
    expect(ten.chunks.flatMap((c) => c.shots).reduce((t, s) => t + s.durationSec, 0)).toBe(600);
    expect(one.chunks[0]!.shots.some((s) => s.mockFail)).toBe(true);
  });

  it('the schema rejects a dialogue shot with two lines or two speakers', () => {
    const sp = loadFixtureScreenplay(60);
    const bad = structuredClone(sp);
    const d = bad.chunks[0]!.shots.find((s) => s.kind === 'dialogue')!;
    d.dialogue.push({ ...d.dialogue[0]!, line: 'a doua replică' });
    expect(ScreenplaySchema.safeParse(bad).success).toBe(false);
    const bad2 = structuredClone(sp);
    bad2.chunks[0]!.shots.find((s) => s.kind === 'dialogue')!.characters.push('mihai');
    expect(ScreenplaySchema.safeParse(bad2).success).toBe(false);
    const bad3 = structuredClone(sp) as unknown as { chunks: { shots: { durationSec: number }[] }[] };
    bad3.chunks[0]!.shots[0]!.durationSec = 7;
    expect(ScreenplaySchema.safeParse(bad3).success).toBe(false);
  });
});

describe('lock', () => {
  it('a second runner on the same DATA_DIR refuses to start', () => {
    makeRunner().start();
    expect(() => makeRunner().start()).toThrow(LockHeldError);
    expect(readLock(tmp.dir)?.pid).toBe(process.pid);
  });

  it('a stale lock (dead pid) is taken over', () => {
    writeFileSync(lockPath(tmp.dir), JSON.stringify({ pid: DEAD_PID, startedAt: '2020-01-01T00:00:00Z' }));
    const lock = acquireLock(tmp.dir);
    expect(lock.info.pid).toBe(process.pid);
    lock.release();
    expect(readLock(tmp.dir)).toBeNull();
  });
});

describe('mock runner', () => {
  it('scripts, waits for cost confirmation, then runs to COMPLETED with retry of the mock failure', async () => {
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner().start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    // Nothing runs before cost confirmation: only the SCREENPLAY step exists.
    await vi.advanceTimersByTimeAsync(2000);
    expect(listStepsByEpisode(db, ep.id).map((s) => s.step)).toEqual(['SCREENPLAY']);
    expect(listShotsByEpisode(db, ep.id).every((s) => s.status === 'PENDING')).toBe(true);
    expect(getEpisode(db, ep.id)!.estCredits).toBeGreaterThan(0);

    confirmCost(db, env, tmp.dir, ep.id, true);
    await runUntil(() => listShotsByEpisode(db, ep.id).some((s) => s.status === 'FAILED'));
    const failed = listShotsByEpisode(db, ep.id).find((s) => s.status === 'FAILED')!;
    expect(failed.spec.mockFail).toBe(true);
    expect(failed.error).toMatch(/Simulated failure/);
    // The other shots keep going; the episode stays GENERATING while one shot is failed.
    await runUntil(() => listShotsByEpisode(db, ep.id).filter((s) => s.status === 'READY').length === 7);
    expect(statusOf(ep.id)).toBe('GENERATING');

    retryShot(db, failed.id);
    await runUntil(() => statusOf(ep.id) === 'COMPLETED');
    const done = getEpisode(db, ep.id)!;
    expect(done.playable).toBe(true);
    expect(listChunks(db, ep.id).map((c) => c.status)).toEqual(['READY']);
    expect(countSteps(db, ep.id)).toBe(expectedSteps(60));
  });

  it('crash mid-episode: a new runner finishes without re-running DONE steps', async () => {
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    const a = makeRunner();
    a.start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, env, tmp.dir, ep.id, true);
    await runUntil(() => listStepsByEpisode(db, ep.id).filter((s) => s.status === 'DONE').length >= 12);
    const doneBefore = new Map(
      listStepsByEpisode(db, ep.id)
        .filter((s) => s.status === 'DONE')
        .map((s) => [s.id, s.finishedAt]),
    );
    const runningAtCrash = listStepsByEpisode(db, ep.id).filter((s) => s.status === 'RUNNING').length;
    expect(runningAtCrash).toBeGreaterThan(0);
    a.crash();
    // The process "died": its pid is gone, so the lock is stale.
    writeFileSync(lockPath(tmp.dir), JSON.stringify({ pid: DEAD_PID, startedAt: 'x' }));

    const b = makeRunner();
    b.start();
    await runUntil(() => listShotsByEpisode(db, ep.id).some((s) => s.status === 'FAILED'));
    retryShot(db, listShotsByEpisode(db, ep.id).find((s) => s.status === 'FAILED')!.id);
    await runUntil(() => statusOf(ep.id) === 'COMPLETED');

    // One row per (shot, step, attempt): nothing was duplicated, and DONE rows were never touched again.
    expect(countSteps(db, ep.id)).toBe(expectedSteps(60));
    for (const s of listStepsByEpisode(db, ep.id)) {
      if (doneBefore.has(s.id)) expect(s.finishedAt).toBe(doneBefore.get(s.id));
    }
    const restarted = episodeEventsAfter(db, ep.id, 0)
      .map(toAppEvent)
      .filter((e) => e.type === 'step.status' && e.payload.event === 'START' && doneBefore.has(String(e.payload.id)));
    // Each previously DONE step was started exactly once (before the crash).
    expect(restarted.length).toBe(doneBefore.size);
  });

  it('chunk 2 never starts before chunk 1 is READY (10-minute fixture)', async () => {
    env = testEnv({ MOCK_STEP_MS: '1', CONCURRENCY_IMAGES: '4', CONCURRENCY_VIDEOS: '4', CONCURRENCY_AUDIO: '4' });
    const ep = createEpisode(db, sampleEpisodeInput(env, 600));
    makeRunner().start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, env, tmp.dir, ep.id, true);
    await runUntil(() => listShotsByEpisode(db, ep.id).some((s) => s.status === 'FAILED'), 120_000);
    retryShot(db, listShotsByEpisode(db, ep.id).find((s) => s.status === 'FAILED')!.id);
    await runUntil(() => statusOf(ep.id) === 'COMPLETED', 120_000);

    const events = episodeEventsAfter(db, ep.id, 0, 100_000).map(toAppEvent);
    const chunks = listChunks(db, ep.id);
    expect(chunks).toHaveLength(5);
    const chunkIdxById = new Map(chunks.map((c) => [c.id, c.idx]));
    const readyAt = new Map<number, number>();
    const startAt = new Map<number, number>();
    const firstShotStepAt = new Map<number, number>();
    const shotChunk = new Map(listShotsByEpisode(db, ep.id).map((s) => [s.id, chunkIdxById.get(s.chunkId)!]));
    for (const e of events) {
      if (e.type === 'chunk.status' && e.payload.to === 'READY') readyAt.set(Number(e.payload.idx), e.id);
      if (e.type === 'chunk.status' && e.payload.to === 'GENERATING') startAt.set(Number(e.payload.idx), e.id);
      if (e.type === 'step.status' && e.shotId && e.payload.to === 'RUNNING') {
        const ci = shotChunk.get(e.shotId)!;
        if (!firstShotStepAt.has(ci)) firstShotStepAt.set(ci, e.id);
      }
    }
    for (let i = 1; i < 5; i++) {
      expect(startAt.get(i)!).toBeGreaterThan(readyAt.get(i - 1)!);
      expect(firstShotStepAt.get(i)!).toBeGreaterThan(readyAt.get(i - 1)!);
    }
    expect(countSteps(db, ep.id)).toBe(expectedSteps(600));
    expect(getEpisode(db, ep.id)!.playable).toBe(true);
  });

  it('a paused episode starts no new step; resume continues', async () => {
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner().start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, env, tmp.dir, ep.id, true);
    await runUntil(() => listStepsByEpisode(db, ep.id).length >= 5);
    pauseEpisode(db, ep.id);
    // Let running steps finish.
    await vi.advanceTimersByTimeAsync(200);
    const started = () => listStepsByEpisode(db, ep.id).filter((s) => s.startedAt !== null).length;
    const startedAfterDrain = started();
    expect(listStepsByEpisode(db, ep.id).filter((s) => s.status === 'RUNNING')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(started()).toBe(startedAfterDrain);
    expect(statusOf(ep.id)).toBe('PAUSED_USER');
    resumeEpisode(db, ep.id);
    expect(statusOf(ep.id)).toBe('GENERATING');
    await runUntil(() => started() > startedAfterDrain);
  });

  it('global pause stops scheduling, including the queue', async () => {
    const r = makeRunner();
    r.start();
    r.pauseAll();
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    await vi.advanceTimersByTimeAsync(3000);
    expect(statusOf(ep.id)).toBe('QUEUED');
    r.resumeAll();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
  });

  it('only one episode holds the slot; the next waits in the queue', async () => {
    const a = createEpisode(db, sampleEpisodeInput(env, 60));
    const b = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner().start();
    await runUntil(() => statusOf(a.id) === 'AWAITING_COST_CONFIRM');
    await vi.advanceTimersByTimeAsync(2000);
    expect(statusOf(b.id)).toBe('QUEUED');
  });

  /** Executor with per-step estimates and actual charges; reaches GENERATING without the confirm-time cap check. */
  async function runWithCosts(
    over: Record<string, string>,
    est: Partial<Record<string, { credits: number; usdMicros: number }>>,
    actual: Partial<Record<string, { credits: number; usdMicros: number }>>,
  ) {
    env = testEnv({ MOCK_STEP_MS: '5', ...over });
    const base = createMockExecutor(5);
    const zero = { credits: 0, usdMicros: 0 };
    const executor = {
      ...base,
      estimate: (ctx: { step: { step: string } }) => est[ctx.step.step] ?? zero,
      run: async (ctx: Parameters<typeof base.run>[0]) => {
        const r = await base.run(ctx);
        return { ...r, ...(actual[ctx.step.step] ?? zero) };
      },
    };
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    const r = new Runner({ db, env, dataDir: tmp.dir, executor });
    runners.push(r);
    r.start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    applyEpisodeEvent(db, ep.id, 'CONFIRM_COST', { costConfirmedAt: new Date().toISOString() });
    return ep;
  }

  it('budget gate counts steps in flight: parallel videos never overshoot the credit cap', async () => {
    const ep = await runWithCosts(
      { MAX_CREDITS_PER_EPISODE: '100', CONCURRENCY_VIDEOS: '4', CONCURRENCY_IMAGES: '4', CONCURRENCY_AUDIO: '4' },
      { VIDEO: { credits: 40, usdMicros: 0 } },
      { VIDEO: { credits: 40, usdMicros: 0 } },
    );
    await runUntil(() => statusOf(ep.id) === 'PAUSED_BUDGET' && listStepsByEpisode(db, ep.id).every((s) => s.status !== 'RUNNING'));
    expect(getEpisode(db, ep.id)!.spentCredits).toBeLessThanOrEqual(100);
    expect(getEpisode(db, ep.id)!.pauseReason).toMatch(/credits/);
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('budget_credits');
  });

  it('a step estimated free that is charged stops the episode (PAUSED_NEEDS_HUMAN), never runs on', async () => {
    const ep = await runWithCosts({ MAX_CREDITS_PER_EPISODE: '100', CONCURRENCY_AUDIO: '2' }, {}, { VOICE: { credits: 500, usdMicros: 0 } });
    await runUntil(() => statusOf(ep.id) === 'PAUSED_NEEDS_HUMAN');
    await vi.advanceTimersByTimeAsync(2000);
    const e = getEpisode(db, ep.id)!;
    expect(e.status).toBe('PAUSED_NEEDS_HUMAN');
    expect(e.pauseReason).toMatch(/estimated free/);
    expect(e.pauseCode).toBe('charged_when_free');
    // At most the steps already in flight when the first charge arrived (CONCURRENCY_AUDIO=2).
    expect(e.spentCredits).toBeLessThanOrEqual(1000);
    // Resuming does not continue past the cap: the gate sees spent > cap.
    const { resumeEpisode: resume } = await import('../src/runner/actions');
    resume(db, ep.id);
    await runUntil(() => statusOf(ep.id) === 'PAUSED_BUDGET');
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('budget_credits');
  });

  it('budget gate enforces the USD cap with in-flight estimates', async () => {
    const ep = await runWithCosts(
      { MAX_USD_PER_EPISODE: '1.00', CONCURRENCY_AUDIO: '4' },
      { VOICE: { credits: 0, usdMicros: 400_000 } },
      { VOICE: { credits: 0, usdMicros: 400_000 } },
    );
    await runUntil(() => statusOf(ep.id) === 'PAUSED_BUDGET' && listStepsByEpisode(db, ep.id).every((s) => s.status !== 'RUNNING'));
    expect(getEpisode(db, ep.id)!.spentUsdMicros).toBeLessThanOrEqual(1_000_000);
    expect(getEpisode(db, ep.id)!.pauseReason).toMatch(/\$1\.00/);
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('budget_usd');
  });

  it('the shipped mock executor estimates from the price table (gate is live in mock runs)', async () => {
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner().start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    confirmCost(db, env, tmp.dir, ep.id, true);
    await runUntil(() => listStepsByEpisode(db, ep.id).some((s) => s.step === 'LIPSYNC'));
    const lip = listStepsByEpisode(db, ep.id).find((s) => s.step === 'LIPSYNC')!;
    expect(lip.estCredits).toBeGreaterThan(0);
    expect(listStepsByEpisode(db, ep.id).find((s) => s.step === 'VOICE')!.estUsdMicros).toBeGreaterThan(0);
  });

  it('an invalid screenplay fails the episode with a readable error and is never replaced by the fixture', async () => {
    const base = createMockExecutor(5);
    const executor = {
      ...base,
      run: async (ctx: Parameters<typeof base.run>[0]) => {
        if (ctx.step.step === 'SCREENPLAY') {
          mkdirSync(ctx.episodeDir, { recursive: true });
          writeFileSync(join(ctx.episodeDir, 'screenplay.json'), JSON.stringify({ title: 'REAL LLM SCREENPLAY', chunks: [] }));
          return { credits: 0, usdMicros: 0 };
        }
        return base.run(ctx);
      },
    };
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    const r = new Runner({ db, env, dataDir: tmp.dir, executor });
    runners.push(r);
    r.start();
    await runUntil(() => statusOf(ep.id) === 'FAILED');
    const e = getEpisode(db, ep.id)!;
    expect(e.error).toMatch(/does not match the required format/);
    expect(e.errorCode).toBe('screenplay_invalid');
    expect(e.title).toBeNull();
    expect(listShotsByEpisode(db, ep.id)).toHaveLength(0);
    expect(listStepsByEpisode(db, ep.id).find((s) => s.step === 'SCREENPLAY')!.status).toBe('FAILED');
  });

  it('a screenplay file that disappears before scripting finishes fails the episode too', async () => {
    const base = createMockExecutor(5);
    const executor = { ...base, run: async () => ({ credits: 0, usdMicros: 0 }) }; // writes nothing
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    const r = new Runner({ db, env, dataDir: tmp.dir, executor });
    runners.push(r);
    r.start();
    await runUntil(() => statusOf(ep.id) === 'FAILED');
    expect(getEpisode(db, ep.id)!.error).toMatch(/produced no file/);
    expect(getEpisode(db, ep.id)!.errorCode).toBe('screenplay_missing');
  });
});
