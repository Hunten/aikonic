import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { episodeEventsAfter } from '../src/db/repos/events';
import { listLlmCalls, llmTotals } from '../src/db/repos/llmCalls';
import { listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { buildExecutor, ProviderNotAvailableError } from '../src/providers/registry';
import { cancelEpisode, confirmCost, episodeEstimate, pauseEpisode, resumeEpisode, retryEpisode } from '../src/runner/actions';
import { episodeDir } from '../src/runner/files';
import { Runner } from '../src/runner/runner';
import { envelope as happyEnvelope, fakeClaude, happy, type FakeAnswer, type FakeCall } from './fake-claude';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];

beforeEach(() => {
  tmp = tempDir('serial-hyb-');
  env = testEnv({ PROVIDER_MODE: 'hybrid', MOCK_STEP_MS: '1', CONCURRENCY_AUDIO: '4', CONCURRENCY_IMAGES: '4', CONCURRENCY_VIDEOS: '4' });
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

function start(answer: (c: FakeCall, n: number) => FakeAnswer, o: { loggedOut?: boolean } = {}) {
  const fake = fakeClaude(answer, o);
  const runner = new Runner({ db, env, dataDir: tmp.dir, executor: buildExecutor(env, { spawner: fake.spawner }), intervalMs: 10 });
  runners.push(runner);
  runner.start();
  return { fake, runner };
}

async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not reached');
}

const statusOf = (id: string) => getEpisode(db, id)!.status;
const newEpisode = (target: 60 | 600 = 60) => createEpisode(db, sampleEpisodeInput(env, target));

describe('buildExecutor (B6)', () => {
  it('hybrid = claude-cli screenplay + mock media; anthropic-api and real media refused; mock unchanged', () => {
    expect(buildExecutor(env).provider).toBe('claude-cli+mock');
    expect(env.providers.qa).toBe('claude-cli'); // ignored: QA stays mock until Phase 5
    expect(() => buildExecutor(testEnv({ PROVIDER_MODE: 'hybrid', LLM_PROVIDER: 'anthropic-api' }))).toThrow(ProviderNotAvailableError);
    // live needs the ffmpeg kit (Magnific MCP media); an older plan value is refused with a clear message
    expect(() => buildExecutor(testEnv({ PROVIDER_MODE: 'live' }))).toThrow(/media kit/);
    expect(() => buildExecutor(testEnv({ PROVIDER_MODE: 'live', IMAGE_PROVIDER: 'magnific-chrome' }))).toThrow(/magnific-mcp/);
    expect(buildExecutor(testEnv()).provider).toBe('mock');
  });
});

describe('hybrid runner with a fake claude (B6, B7, B9)', () => {
  it('1 minute trailer: login check + ONE call, llm_calls rows, progress events, estimate from the stored screenplay, COMPLETED, no QA call', async () => {
    const ep = newEpisode();
    const { fake } = start(happy(60));
    await waitFor(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    expect(fake.calls.map((c) => c.kind)).toEqual(['auth', 'trailer']);
    const rows = listLlmCalls(db, ep.id);
    // SCREENPLAY_MODEL (default sonnet) writes the whole trailer in one call.
    expect(rows.map((r) => [r.purpose, r.attempt, r.ok, r.model])).toEqual([['screenplay.trailer', 1, 1, 'sonnet']]);
    expect(rows[0]!.cache_write_tokens).toBeGreaterThan(0);
    expect(llmTotals(db, ep.id).calls).toBe(1);
    const progress = episodeEventsAfter(db, ep.id, 0).filter((e) => e.type === 'screenplay.progress').map((e) => JSON.parse(e.payload));
    expect(progress.map((p: { done: number; total: number }) => `${p.done}/${p.total}`)).toEqual(['0/1', '1/1']);
    const est = episodeEstimate(db, env, tmp.dir, ep.id)!;
    expect(est.total.credits).toBeGreaterThan(0);
    expect(getEpisode(db, ep.id)!.title).toBe('Episod de test');
    confirmCost(db, env, tmp.dir, ep.id, true);
    await waitFor(() => statusOf(ep.id) === 'COMPLETED');
    expect(fake.calls).toHaveLength(2); // nothing after the screenplay: no QA spawn
  });

  it('limit -> PAUSED_RATE_LIMIT (manual resume makes exactly the remaining calls); login -> PAUSED_NEEDS_HUMAN', async () => {
    let limited = false;
    const ep = newEpisode(600);
    const { fake } = start((c) => {
      if (c.kind === 'chunk' && c.chunk === 2 && !limited) {
        limited = true;
        return 'rate-limit-429';
      }
      return happy(600)(c);
    });
    await waitFor(() => statusOf(ep.id) === 'PAUSED_RATE_LIMIT');
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('rate_limit');
    expect(listStepsByEpisode(db, ep.id)[0]!.status).toBe('PENDING');
    const before = fake.pCalls().length;
    expect(before).toBe(4);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.pCalls()).toHaveLength(4); // nothing runs while paused (no auto-resume)
    resumeEpisode(db, ep.id);
    await waitFor(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    expect(fake.pCalls().slice(4).map((c) => c.chunk)).toEqual([2, 3, 4]);
    expect(listLlmCalls(db, ep.id).filter((r) => r.ok === 0).map((r) => r.purpose)).toEqual(['screenplay.chunk.2']);

    const ep2 = newEpisode();
    cancelEpisode(db, ep.id);
    runners.splice(0).forEach((r) => r.stop());
    const s2 = start(happy(60), { loggedOut: true });
    await waitFor(() => statusOf(ep2.id) === 'PAUSED_NEEDS_HUMAN');
    expect(getEpisode(db, ep2.id)!.pauseCode).toBe('needs_login');
    expect(s2.fake.pCalls()).toHaveLength(0); // nothing spent
  });

  it.each([
    ['declined', 'declined'],
    ['crisis', 'declined_crisis'],
  ])('%s -> FAILED with code %s, one call', async (fixture, code) => {
    const ep = newEpisode();
    const { fake } = start(() => fixture);
    await waitFor(() => statusOf(ep.id) === 'FAILED');
    expect(getEpisode(db, ep.id)!.errorCode).toBe(code);
    expect(fake.pCalls()).toHaveLength(1);
  });

  it('invalid after 2 repairs -> FAILED listing the issues; never more than 3 invocations, also across runner retries', async () => {
    const ep = newEpisode();
    const { fake } = start((c) => (c.kind === 'trailer' ? { stdout: 'not json', code: 1 } : happy(60)(c)));
    await waitFor(() => statusOf(ep.id) === 'FAILED');
    // garbage is an ordinary error: the runner retried the step twice, the budget capped the call at 3 invocations
    expect(fake.pCalls()).toHaveLength(3);
    expect(listLlmCalls(db, ep.id)).toHaveLength(3);

    const ep2 = newEpisode();
    cancelEpisode(db, ep.id);
    const bad = { envelope: { ...JSON.parse(JSON.stringify(happyEnvelope('trailer-60'))), structured_output: { nope: 1 } } };
    runners.splice(0).forEach((r) => r.stop());
    const s2 = start(() => bad);
    await waitFor(() => statusOf(ep2.id) === 'FAILED');
    expect(s2.fake.pCalls()).toHaveLength(3);
    const e = getEpisode(db, ep2.id)!;
    expect(e.errorCode).toBe('screenplay_invalid');
    expect(e.error).toMatch(/declined|characters|title/);
    // manual retry: fresh budget and a fresh automatic-retry counter
    retryEpisode(db, ep2.id);
    await waitFor(() => statusOf(ep2.id) === 'FAILED' && s2.fake.pCalls().length === 6);
    const step = listStepsByEpisode(db, ep2.id)[0]!;
    expect(step.outputMeta?.cycle).toBe(1);
  });

  it('cancel aborts the running claude at once; user pause lets the call finish and stops before the next', async () => {
    const ep = newEpisode();
    const { fake } = start((c) => (c.kind === 'trailer' ? { hang: true } : 'bible-60'));
    await waitFor(() => fake.pCalls().some((c) => c.kind === 'trailer'));
    cancelEpisode(db, ep.id);
    await waitFor(() => fake.pCalls().at(-1)!.opts.signal!.aborted === true);
    await waitFor(() => listStepsByEpisode(db, ep.id)[0]!.status === 'PENDING');
    expect(statusOf(ep.id)).toBe('CANCELLED');

    runners.splice(0).forEach((r) => r.stop());
    const ep2 = newEpisode(600);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const s2 = start((c) => {
      if (c.kind === 'chunk' && c.chunk === 0) {
        // pause while chunk 0 is running; the call still finishes
        pauseEpisode(db, ep2.id);
        release();
      }
      return happy(600)(c);
    });
    await gate;
    await waitFor(() => listStepsByEpisode(db, ep2.id)[0]!.status === 'PENDING');
    expect(statusOf(ep2.id)).toBe('PAUSED_USER');
    expect(s2.fake.pCalls().map((c) => c.chunk ?? 'bible')).toEqual(['bible', 0]);
    expect(existsSync(join(episodeDir(tmp.dir, ep2.id), 'work', 'chunk-0.json'))).toBe(true);
    resumeEpisode(db, ep2.id);
    await waitFor(() => statusOf(ep2.id) === 'AWAITING_COST_CONFIRM');
    expect(s2.fake.pCalls().map((c) => c.chunk ?? 'bible')).toEqual(['bible', 0, 1, 2, 3, 4]);
  });

  it('REVIEW-PHASE2 fix 2: restarts during a call cannot relaunch it uncounted; FAILED with a readable code, Retry completes', async () => {
    const ep = newEpisode();
    let total = 0;
    // Three server lifetimes: each starts the bible call and is stopped while it runs (as `tsx watch` does on save).
    for (let i = 0; i < 3; i++) {
      const { fake, runner } = start((c) => (c.kind === 'trailer' ? { hang: true } : happy(60)(c)));
      await waitFor(() => fake.pCalls().length === 1);
      runner.stop();
      runners.splice(runners.indexOf(runner), 1);
      await waitFor(() => fake.pCalls()[0]!.opts.signal!.aborted === true);
      await new Promise((r) => setTimeout(r, 30));
      total += fake.pCalls().length;
    }
    expect(total).toBe(3);
    // Fourth lifetime: nothing is started, the episode fails with its own code (EN/RO text in the UI).
    const s4 = start(happy(60));
    await waitFor(() => statusOf(ep.id) === 'FAILED');
    expect(s4.fake.pCalls()).toHaveLength(0);
    const e = getEpisode(db, ep.id)!;
    expect(e.errorCode).toBe('screenplay_launch_limit');
    expect(e.error).toMatch(/started 3 times .* without an answer/);
    // the manual retry starts a new cycle with 3 fresh launches
    retryEpisode(db, ep.id);
    await waitFor(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    expect(s4.fake.pCalls().map((c) => c.kind)).toEqual(['trailer']);
  });
});
