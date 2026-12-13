import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { spentToday } from '../src/db/repos/creditSpend';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { isPreChargeRefusal, WaitOutSchema } from '../src/providers/magnific-mcp/batch';
import { McpCli, McpUnknownOutcomeError } from '../src/providers/magnific-mcp/cli';
import { NeedsHumanError, RateLimitError } from '../src/providers/types';
import { buildExecutor } from '../src/providers/registry';
import { resumeEpisode } from '../src/runner/actions';
import { episodeDir } from '../src/runner/files';
import { Runner } from '../src/runner/runner';
import { fakeMcpKit, fakeMcpWorld, type FakeMcpOptions } from './fake-mcp';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * docs/REVIEW-PIPELINE.md "Re-check 2", finding B (MUST FIX): a submit tool call that answers with an error is never
 * taken as "nothing was created". The creation may exist (e.g. Magnific accepted the request, then the MCP call timed
 * out): it is booked at its estimate, the marker stays, the step is `mcp_submit_unknown` and is never bought again
 * automatically. Only a clear pre-charge validation refusal without a creation id clears the marker, and is retried at
 * most once per cycle. Fake `claude` + fake Magnific; nothing real is spawned or paid.
 */

let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];
const LIVE = { PROVIDER_MODE: 'live', COST_CONFIRM: 'auto', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' } as const;

beforeEach(() => {
  tmp = tempDir('serial-rc2-');
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

function start(world: ReturnType<typeof fakeMcpWorld>, over: Record<string, string> = {}) {
  env = testEnv({ ...LIVE, ...over });
  const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit: fakeMcpKit(), batchWindowMs: 15, backoffMs: 5 });
  const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
  runners.push(runner);
  runner.start();
  return runner;
}

async function until(pred: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const statusOf = (id: string) => getEpisode(db, id)!.status;
const steps = (id: string) => listStepsByEpisode(db, id);
const newEpisode = () => createEpisode(db, sampleEpisodeInput(testEnv({ ...LIVE }), 60));
const ended = (id: string) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(statusOf(id));
const TIMEOUT = 'MCP error -32001: Request timed out';

/** Runs one film with the given fake; returns the steps whose tool call answered with an error. */
async function runFilm(o: FakeMcpOptions, op: 'video' | 'image' | undefined) {
  const world = fakeMcpWorld(o);
  const ep = newEpisode();
  start(world);
  await until(() => ended(ep.id));
  const tool = { video: 'VIDEO', image: 'START_FRAME' } as const;
  const errored = steps(ep.id).filter((s) => (op ? s.step === tool[op] || (op === 'image' && s.step === 'REF_IMAGE') : s.estCredits > 0) && world.submitsOf(s.id) > 0);
  return { world, ep, errored };
}

describe('Re-check 2 finding B: a submit that answers with a tool error is never bought again', () => {
  it('accepted, then a timeout error (every submit): each step bought once, mcp_submit_unknown, booked at the estimate, ledger >= charged', async () => {
    const { world, ep, errored } = await runFilm({ submitToolError: { text: TIMEOUT, create: true } }, undefined);
    expect(errored.length).toBeGreaterThan(0);
    for (const s of errored) {
      expect(world.submitsOf(s.id)).toBe(1); // was 3 (two automatic retries)
      expect(world.boughtFor(s.id)).toBe(1);
      expect(s.outputMeta?.errorCode).toBe('mcp_submit_unknown');
      expect(s.credits).toBe(s.estCredits);
      expect(s.outputMeta?.mcpSubmitPending).toBe(0); // the marker stays: never resubmitted without a new cycle
    }
    expect(world.charged()).toBeGreaterThan(0);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged()); // was 0 vs 1827 in the review repro
    expect(getEpisode(db, ep.id)!.spentCredits).toBe(spentToday(db));
  }, 40_000);

  it('only the videos error after acceptance: the videos are bought once and substituted; the film completes; ledger >= charged', async () => {
    const { world, ep, errored } = await runFilm({ submitToolError: { op: 'video', text: TIMEOUT, create: true } }, 'video');
    expect(statusOf(ep.id)).toBe('COMPLETED');
    expect(errored.length).toBeGreaterThan(0);
    expect(errored.every((s) => world.boughtFor(s.id) === 1 && world.submitsOf(s.id) === 1 && s.outputMeta?.errorCode === 'mcp_submit_unknown')).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  it('the model calls a timeout "invalid": the tool text decides, not the model (still unknown, never bought again)', async () => {
    const { world, errored } = await runFilm({ submitToolError: { op: 'video', text: TIMEOUT, create: true, errorKind: 'invalid' } }, 'video');
    expect(errored.every((s) => world.submitsOf(s.id) === 1 && s.outputMeta?.errorCode === 'mcp_submit_unknown')).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  it('malformed / partial / unknown-shape error texts are unknown outcomes too', async () => {
    for (const text of ['', '{"status":"processing"', 'Internal error', '{"error":{"code":500}}', 'partial result: 1 of 2 items']) {
      const { world, errored } = await runFilm({ submitToolError: { op: 'video', text, create: true } }, 'video');
      expect(errored.length, text).toBeGreaterThan(0);
      expect(errored.every((s) => world.submitsOf(s.id) === 1 && s.outputMeta?.errorCode === 'mcp_submit_unknown'), text).toBe(true);
      expect(spentToday(db), text).toBeGreaterThanOrEqual(world.charged());
      for (const r of runners.splice(0)) r.stop();
      db.close();
      tmp.cleanup();
      tmp = tempDir('serial-rc2-');
      db = openTestDb(tmp.dir);
    }
  }, 120_000);

  it('a validation error that names a creation id is not a refusal: unknown, booked, never bought again', async () => {
    const text = '{"error":"validation failed: duration must be one of 4, 6, 8","identifier":"cr-ghost-1"}';
    const { world, errored } = await runFilm({ submitToolError: { op: 'video', text, create: true } }, 'video');
    expect(errored.every((s) => world.submitsOf(s.id) === 1 && s.outputMeta?.errorCode === 'mcp_submit_unknown' && s.credits === s.estCredits)).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  it('a clear pre-charge validation refusal (no id): the marker is cleared, at most one automatic retry, nothing booked', async () => {
    const text = 'MCP error -32602: Invalid params: duration must be one of 4, 6, 8';
    const { world, ep, errored } = await runFilm({ submitToolError: { op: 'video', text, create: false } }, 'video');
    expect(statusOf(ep.id)).toBe('COMPLETED');
    expect(errored.length).toBeGreaterThan(0);
    for (const s of errored) {
      expect(world.submitsOf(s.id)).toBe(2); // the first try + one retry, never 3
      expect(world.boughtFor(s.id)).toBe(0);
      expect(s.outputMeta?.errorCode).toBe('mcp_invalid');
      expect(s.credits).toBe(0);
    }
    expect(spentToday(db)).toBe(world.charged());
  }, 40_000);

  it('a refusal that goes away: the one retry buys the video once', async () => {
    const text = 'MCP error -32602: Invalid params: duration must be one of 4, 6, 8';
    const { world, ep, errored } = await runFilm({ submitToolError: { op: 'video', text, create: false, times: 1 } }, 'video');
    expect(statusOf(ep.id)).toBe('COMPLETED');
    const retried = errored.filter((s) => world.submitsOf(s.id) === 2);
    expect(retried).toHaveLength(1);
    expect(world.boughtFor(retried[0]!.id)).toBe(1);
    expect(retried[0]!.status).toBe('DONE');
    expect(errored.every((s) => world.boughtFor(s.id) === 1)).toBe(true);
    expect(spentToday(db)).toBe(world.charged());
  }, 40_000);

  it('Magnific login error from the tool: the film pauses (needs_mcp_auth), the step is booked and kept unknown; resume buys it no second time', async () => {
    const world = fakeMcpWorld({ submitToolError: { text: 'Authentication required: please sign in to Magnific', create: false, times: 1 } });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'PAUSED_NEEDS_HUMAN');
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('needs_mcp_auth');
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING') && world.submitsInFlight() === 0);
    const hit = steps(ep.id).find((s) => world.submitsOf(s.id) === 1 && s.outputMeta?.mcpToolCalled === true && s.credits === s.estCredits);
    expect(hit).toBeDefined();
    resumeEpisode(db, ep.id);
    await until(() => ended(ep.id));
    const after = steps(ep.id).find((s) => s.id === hit!.id)!;
    expect(world.submitsOf(after.id)).toBe(1);
    expect(after.outputMeta?.errorCode).toBe('mcp_submit_unknown');
    expect(after.credits).toBe(after.estCredits);
    expect(steps(ep.id).filter((s) => s.estCredits > 0).every((s) => world.submitsOf(s.id) <= 1)).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);
});

describe('isPreChargeRefusal (fail-closed)', () => {
  it.each([
    ['MCP error -32602: Invalid params: duration must be one of 4, 6, 8', true],
    ['Validation error: aspect_ratio must be one of 16:9, 9:16', true],
    ['{"error":"invalid argument: resolution is required"}', true],
    ['unknown parameter "foo"', true],
    [TIMEOUT, false],
    ['Request timed out', false],
    ['', false],
    ['   ', false],
    ['Internal server error', false],
    ['HTTP 502 Bad Gateway', false],
    ['invalid params; please try again', false],
    ['validation failed, creation cr-123 was queued', false],
    ['{"error":"invalid params","identifier":"cr-1"}', false],
    ['{"error":"invalid params","creationId":"abc"}', false],
    ['invalid params (id: cr-9)', false],
    ['Not enough credits: invalid balance', false],
    ['Authentication required', false],
    ['Too many concurrent requests: invalid', false],
    ['Something went wrong', false],
    ['{"status":"processing"}', false],
  ])('%j -> %s', (text, want) => {
    expect(isPreChargeRefusal(text)).toBe(want);
  });
});

describe('flaky full-suite failures, fixed at the cause', () => {
  it('COMPLETED is never visible before the playlist has ENDLIST (checked in the very microtask after the commit)', async () => {
    const world = fakeMcpWorld();
    const ep = newEpisode();
    const seen: boolean[] = [];
    db.bus.on('event', (row: { type: string; episode_id: string | null; payload: string }) => {
      if (row.type !== 'episode.status' || row.episode_id !== ep.id) return;
      if ((JSON.parse(row.payload) as { to?: string }).to !== 'COMPLETED') return;
      // Runs after the runner's synchronous tick, before any timer/immediate: what any reader could see first.
      queueMicrotask(() => {
        const p = join(episodeDir(tmp.dir, ep.id), 'hls', 'playlist.m3u8');
        seen.push(existsSync(p) && readFileSync(p, 'utf8').includes('#EXT-X-ENDLIST'));
      });
    });
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    expect(seen).toEqual([true]);
  }, 40_000);

  it('SPLIT while the parent shot\'s start frame is being bought: the image is still booked (ledger = charged)', async () => {
    // Hold every image submit of a voiced shot's START_FRAME until that shot has been split away (its rows deleted).
    let ep: ReturnType<typeof newEpisode>;
    const splitParents = () => new Set(steps(ep.id).length ? db.all<{ parent_shot_id: string }>('SELECT parent_shot_id FROM shots WHERE episode_id = ? AND parent_shot_id IS NOT NULL', ep.id).map((r) => r.parent_shot_id) : []);
    let held = 0;
    let heldSplit = 0;
    const world = fakeMcpWorld({
      voiceWps: 1.5,
      // Voices slow, images fast: start frames are bought while the voices (and so the splits) are still to come.
      delays: { voice: 400, image: 5 },
      holdSubmit: (items) => {
        const rows = items.map((i) => db.get<{ shot_id: string | null; step: string }>('SELECT shot_id, step FROM steps WHERE id = ?', i.key));
        const shotIds = rows.filter((r) => r?.step === 'START_FRAME' && r.shot_id).map((r) => r!.shot_id!);
        // Never hold a launch that also carries the VOICE of one of those shots (that would hold the split itself).
        if (shotIds.length === 0 || rows.some((r) => r?.step === 'VOICE' && shotIds.includes(r.shot_id ?? ''))) return undefined;
        held++;
        // Released once each shot is either split away (row gone) or timed (final length set): never a deadlock.
        const settled = (id: string) => {
          const r = db.get<{ final_sec: number | null }>('SELECT final_sec FROM shots WHERE id = ?', id);
          return !r || r.final_sec !== null;
        };
        return until(() => shotIds.every(settled), 5_000)
          .catch(() => undefined)
          .then(() => {
            if (shotIds.some((id) => !db.get('SELECT 1 AS x FROM shots WHERE id = ?', id))) heldSplit++;
          });
      },
    });
    ep = newEpisode();
    // Enough audio/image slots that a held start-frame launch never keeps its own shot's VOICE from starting.
    start(world, { CONCURRENCY_AUDIO: '16', CONCURRENCY_IMAGES: '16' });
    await until(() => statusOf(ep.id) === 'COMPLETED', 40_000);
    expect(held).toBeGreaterThan(0);
    expect(splitParents().size).toBeGreaterThan(0);
    expect(heldSplit).toBeGreaterThan(0); // at least one held start frame came back after its shot was split away
    expect(spentToday(db)).toBe(world.charged());
    expect(getEpisode(db, ep.id)!.spentCredits).toBe(world.charged());
  }, 60_000);
});

describe('Re-check 2 findings C, D, E', () => {
  it('C: a credit-like number in the submit answer (a balance of 7) never books a step below its estimate', async () => {
    // Prices only at submit (the wait reports none), and a balance field before the creation in every submit answer.
    const world = fakeMcpWorld({ creditsAtSubmit: true, balanceInSubmit: 7 });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    const paid = steps(ep.id).filter((s) => s.remoteRef && s.estCredits > 0);
    expect(paid.length).toBeGreaterThan(0);
    expect(paid.filter((s) => s.credits < s.estCredits).map((s) => [s.step, s.credits, s.estCredits])).toEqual([]);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged()); // pre-fix: every video booked at 7
  }, 40_000);

  it('C: a lower real price is still booked down, but only from a wait result that names the creation', async () => {
    const world = fakeMcpWorld({ priceFactor: 0.5 });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    const vids = steps(ep.id).filter((s) => s.step === 'VIDEO');
    expect(vids.every((s) => s.credits < s.estCredits)).toBe(true); // lowered by the wait result (id-named price)
    // Images report their (half) price only in the submit answer, which may not lower a booking: they stay at the
    // estimate, so the ledger is above what was charged by exactly that difference (the safe direction).
    const imgs = steps(ep.id).filter((s) => s.remoteRef && (s.step === 'START_FRAME' || s.step === 'REF_IMAGE'));
    expect(imgs.every((s) => s.credits === s.estCredits)).toBe(true);
    const imgReal = [...world.creations.values()].filter((c) => c.op === 'image').reduce((t, c) => t + c.credits, 0);
    expect(spentToday(db)).toBe(world.charged() - imgReal + imgs.reduce((t, s) => t + s.estCredits, 0));
  }, 40_000);

  it('D: a film with no surviving shot ends FAILED (no_shots), never COMPLETED with 0 segments, and has no playlist', async () => {
    const world = fakeMcpWorld({ submitToolError: { op: 'image', text: 'Internal error', create: true } });
    const ep = newEpisode();
    start(world);
    await until(() => ended(ep.id));
    const e = getEpisode(db, ep.id)!;
    expect(e.status).toBe('FAILED');
    expect(e.errorCode).toBe('no_shots');
    expect(existsSync(join(episodeDir(tmp.dir, ep.id), 'hls', 'playlist.m3u8'))).toBe(false);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  describe('E: a launch without a result line is classified from structured events, not from text in stdout', () => {
    const launch = (stdout: string, code = 1) => {
      const cli = new McpCli({ env: testEnv({ ...LIVE }), spawner: async () => ({ code, stdout, stderr: '', durationMs: 1 }) });
      return cli.launch({ purpose: 'mcp:wait:wait', prompt: 'Wait', schema: WaitOutSchema, allowedTools: ['mcp__magnific__creations_wait'], guard: () => null, maxTurns: 3 });
    };
    const toolResult = (text: string) =>
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__magnific__creations_wait', input: { creationIdentifiers: ['cr-1'], timeoutSeconds: 55 } }] } })}\n${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } })}\n`;

    it('a stray "401" / "429" in plain stdout decides nothing (unknown outcome, not login, not rate limit)', async () => {
      const e = await launch('upstream said 401 Unauthorized, then HTTP 429 too many requests; connection reset').catch((x: unknown) => x);
      expect(e).toBeInstanceOf(McpUnknownOutcomeError);
    });

    it('"401" / "usage limit" inside a tool_result, then a crash: unknown outcome', async () => {
      const e = await launch(`${toolResult('creation cr-1: error 401 not logged in; usage limit reached')}boom: connection reset`).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(McpUnknownOutcomeError);
      expect(e).not.toBeInstanceOf(NeedsHumanError);
    });

    it('a structured CLI error event with status 429 -> rate limit; with 401 -> login', async () => {
      const rl = await launch(`${toolResult('ok')}${JSON.stringify({ type: 'system', subtype: 'api_error', error: 'rate_limit_error', api_error_status: 429 })}\n`).catch((x: unknown) => x);
      expect(rl).toBeInstanceOf(RateLimitError);
      const li = await launch(`${JSON.stringify({ type: 'system', subtype: 'api_error', error: { type: 'authentication_error', message: 'OAuth token has expired' }, api_error_status: 401 })}\n`).catch((x: unknown) => x);
      expect(li).toBeInstanceOf(NeedsHumanError);
      expect((li as NeedsHumanError).reason).toBe('login');
    });

    it('a rate_limit_event with status "rejected" and no result line -> rate limit', async () => {
      const e = await launch(`${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } })}\n`).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RateLimitError);
    });
  });
});
