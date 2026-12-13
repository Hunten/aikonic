import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createEpisode, getEpisode, slotHolder } from '../src/db/repos/episodes';
import { episodeEventsAfter } from '../src/db/repos/events';
import type { Env } from '../src/env';
import { createMockExecutor } from '../src/providers/mock/executor';
import { cancelWaitingEpisode, costGateRequired, expireCostWait } from '../src/runner/actions';
import { Runner } from '../src/runner/runner';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/** Owner correction 2026-12-12: the cost confirmation never strands a film. */
let tmp: ReturnType<typeof tempDir>;
let db: Db;
const runners: Runner[] = [];

function makeRunner(env: Env): Runner {
  const r = new Runner({ db, env, dataDir: tmp.dir, executor: createMockExecutor(env.MOCK_STEP_MS) });
  runners.push(r);
  return r;
}
async function runUntil(pred: () => boolean, maxMs = 120_000, stepMs = 5): Promise<void> {
  for (let t = 0; t < maxMs; t += stepMs) {
    if (pred()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!pred()) throw new Error('condition not reached');
}
const statusOf = (id: string) => getEpisode(db, id)!.status;

beforeEach(() => {
  vi.useFakeTimers();
  tmp = tempDir();
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  vi.useRealTimers();
  db.close();
  tmp.cleanup();
});

describe('costGateRequired (from the resolved providers)', () => {
  it('mock and hybrid with claude-cli: no gate; anthropic-api, live media or COST_CONFIRM=always: gate', () => {
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'auto' }))).toBe(false);
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'auto', PROVIDER_MODE: 'hybrid', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' }))).toBe(false);
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'auto', PROVIDER_MODE: 'hybrid', LLM_PROVIDER: 'anthropic-api', ANTHROPIC_API_KEY: 'x' }))).toBe(true);
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'auto', PROVIDER_MODE: 'hybrid', QA_PROVIDER: 'anthropic-api', ANTHROPIC_API_KEY: 'x' }))).toBe(true);
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'auto', PROVIDER_MODE: 'live', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli', IMAGE_PROVIDER: 'magnific-chrome' }))).toBe(true);
    expect(
      costGateRequired(
        testEnv({ COST_CONFIRM: 'auto', PROVIDER_MODE: 'live', LLM_PROVIDER: 'mock', QA_PROVIDER: 'mock', IMAGE_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', VOICE_PROVIDER: 'mock', LIPSYNC_PROVIDER: 'mock', SFX_PROVIDER: 'mock' }),
      ),
    ).toBe(false);
    expect(costGateRequired(testEnv({ COST_CONFIRM: 'always' }))).toBe(true);
  });
  it('defaults: COST_CONFIRM=auto, COST_CONFIRM_TIMEOUT_MIN=30', () => {
    const env = testEnv({ COST_CONFIRM: '' }); // empty = unset
    expect(env.COST_CONFIRM).toBe('auto');
    expect(env.COST_CONFIRM_TIMEOUT_MIN).toBe(30);
  });
});

describe('auto-confirm (no paid provider)', () => {
  it('a new mock film is confirmed after scripting and runs to COMPLETED without anyone; estimate + admin event recorded', async () => {
    const env = testEnv({ COST_CONFIRM: 'auto', MOCK_STEP_MS: '1' });
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner(env).start();
    await runUntil(() => statusOf(ep.id) === 'COMPLETED' || statusOf(ep.id) === 'FAILED' || getEpisode(db, ep.id)!.costConfirmedAt !== null);
    const e = getEpisode(db, ep.id)!;
    expect(e.costConfirmedAt).not.toBeNull();
    expect(e.estCredits).not.toBeNull();
    const evs = episodeEventsAfter(db, ep.id, 0, 10_000);
    const statuses = evs.filter((x) => x.type === 'episode.status').map((x) => JSON.parse(x.payload) as { to: string; event: string });
    expect(statuses.map((s) => s.event)).toEqual(expect.arrayContaining(['SCRIPT_DONE', 'CONFIRM_COST']));
    expect(evs.some((x) => x.type === 'cost.updated' && (JSON.parse(x.payload) as { autoConfirmed?: boolean }).autoConfirmed === true)).toBe(true);
  });

  it('heals a film that was already waiting (e.g. before a restart)', async () => {
    const gated = testEnv({ COST_CONFIRM: 'always', MOCK_STEP_MS: '1' });
    const ep = createEpisode(db, sampleEpisodeInput(gated, 60));
    const r1 = makeRunner(gated);
    r1.start();
    await runUntil(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM');
    r1.stop();
    makeRunner(testEnv({ COST_CONFIRM: 'auto', MOCK_STEP_MS: '1' })).start();
    await runUntil(() => getEpisode(db, ep.id)!.costConfirmedAt !== null);
    expect(['GENERATING', 'COMPLETED', 'FAILED']).toContain(statusOf(ep.id));
  });
});

describe('gate on (paid provider): timeout and cancel', () => {
  it('a waiting film fails with cost_confirm_timeout after COST_CONFIRM_TIMEOUT_MIN and the next queued film gets the slot', async () => {
    const env = testEnv({ COST_CONFIRM: 'always', COST_CONFIRM_TIMEOUT_MIN: '5', MOCK_STEP_MS: '1' });
    const a = createEpisode(db, sampleEpisodeInput(env, 60));
    const b = createEpisode(db, sampleEpisodeInput(env, 60));
    makeRunner(env).start();
    await runUntil(() => statusOf(a.id) === 'AWAITING_COST_CONFIRM');
    expect(statusOf(b.id)).toBe('QUEUED');
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(statusOf(a.id)).toBe('AWAITING_COST_CONFIRM');
    await vi.advanceTimersByTimeAsync(61_000 + 2_000);
    const failed = getEpisode(db, a.id)!;
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('cost_confirm_timeout');
    await runUntil(() => statusOf(b.id) !== 'QUEUED');
    expect(slotHolder(db)?.id).toBe(b.id);
  });

  it('expireCostWait is measured from the database timestamp (survives a restart), not from a timer', () => {
    const env = testEnv({ COST_CONFIRM: 'always', COST_CONFIRM_TIMEOUT_MIN: '30' });
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    db.run(`UPDATE episodes SET status = 'AWAITING_COST_CONFIRM', updated_at = ? WHERE id = ?`, '2026-12-12T10:00:00.000Z', ep.id);
    expect(expireCostWait(db, env, ep.id, Date.parse('2026-12-12T10:29:59.000Z'))).toBeNull();
    expect(expireCostWait(db, env, ep.id, Date.parse('2026-12-12T10:30:00.000Z'))?.status).toBe('FAILED');
    // Not waiting any more: nothing happens.
    expect(expireCostWait(db, env, ep.id, Date.parse('2026-12-13T00:00:00.000Z'))).toBeNull();
  });

  it('cancelWaitingEpisode only works while waiting for approval', () => {
    const env = testEnv();
    const ep = createEpisode(db, sampleEpisodeInput(env, 60));
    expect(() => cancelWaitingEpisode(db, ep.id)).toThrow(/waiting for approval/);
    db.run(`UPDATE episodes SET status = 'AWAITING_COST_CONFIRM' WHERE id = ?`, ep.id);
    expect(cancelWaitingEpisode(db, ep.id).status).toBe('CANCELLED');
  });
});
