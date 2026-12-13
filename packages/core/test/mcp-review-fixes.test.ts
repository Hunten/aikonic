import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { spentToday } from '../src/db/repos/creditSpend';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { listShotsOrdered } from '../src/db/repos/shots';
import { checkpointStep, createStep, listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { StreamWatcher, extractCreationId, extractCredits, sameArgs, appearsIn } from '../src/providers/magnific-mcp/stream';
import { checkContentType, checkMediaBytes } from '../src/providers/magnific-mcp/fetcher';
import { buildExecutor } from '../src/providers/registry';
import { cancelEpisode, deleteEpisode } from '../src/runner/actions';
import { episodeDir } from '../src/runner/files';
import { Runner } from '../src/runner/runner';
import { fakeMcpKit, fakeMcpWorld } from './fake-mcp';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * Regression tests for docs/REVIEW-PIPELINE.md MUST FIX items 1, 3, 4 and 6 (items 2 and 5 are server routes:
 * apps/server/test/review-pipeline.test.ts). Fake `claude` (stream-json) + fake Magnific world; nothing real is spawned,
 * downloaded or paid.
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/claude/stream-json-structured.jsonl', import.meta.url));

let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];
const LIVE = { PROVIDER_MODE: 'live', COST_CONFIRM: 'auto', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' } as const;

beforeEach(() => {
  tmp = tempDir('serial-rev-');
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

function start(world: ReturnType<typeof fakeMcpWorld>, over: Record<string, string> = {}, kit = fakeMcpKit()) {
  env = testEnv({ ...LIVE, ...over });
  const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit, batchWindowMs: 15, backoffMs: 5 });
  const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
  runners.push(runner);
  runner.start();
  return { runner, kit };
}

async function until(pred: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const statusOf = (id: string) => getEpisode(db, id)!.status;
const steps = (id: string) => listStepsByEpisode(db, id);
const newEpisode = () => createEpisode(db, sampleEpisodeInput(testEnv({ ...LIVE }), 60));
const playlist = (id: string) => {
  const p = join(episodeDir(tmp.dir, id), 'hls', 'playlist.m3u8');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};
const PAID = ['REF_IMAGE', 'START_FRAME', 'VIDEO', 'VOICE', 'SFX', 'LIPSYNC'];

describe('item 1: a failed or moderated shot never strands the film or the queue', () => {
  it('moderated video: bought at most twice, then a still-frame substitute; ENDLIST; the next queued film runs', async () => {
    const world = fakeMcpWorld({ failOp: 'video', failNth: 3 });
    const ep = newEpisode();
    const second = newEpisode();
    const { kit } = start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    expect(playlist(ep.id)).toContain('#EXT-X-ENDLIST');
    const shots = listShotsOrdered(db, ep.id);
    const degraded = shots.filter((s) => s.warning === 'fallback_still');
    expect(degraded).toHaveLength(1);
    expect(degraded[0]!.error).toMatch(/moderation|could not make/i); // the admin sees why
    const vid = steps(ep.id).find((s) => s.step === 'VIDEO' && s.shotId === degraded[0]!.id)!;
    expect(vid.outputMeta?.errorCode).toBe('mcp_creation_failed');
    expect(world.boughtFor(vid.id)).toBe(2); // first buy + one re-buy, never more
    // The substitute MIX held the shot's own start frame (a still image is the "video" input), nothing new was bought.
    const fallbackMix = kit.calls.find((a) => a.includes('-frames:v') && a[a.indexOf('-i') + 1]!.endsWith('start.img'));
    expect(fallbackMix).toBeDefined();
    // Every shot is in the playlist (the substitute too).
    expect((playlist(ep.id).match(/#EXTINF/g) ?? []).length).toBe(shots.length);
    // The slot was freed: the second film starts (and here finishes).
    await until(() => statusOf(second.id) === 'COMPLETED', 30_000);
  }, 70_000);

  it('a substitute that cannot be made drops the shot (left out of the film); the film still completes with ENDLIST', async () => {
    const world = fakeMcpWorld({ failOp: 'video', failNth: 2 });
    const kit = fakeMcpKit();
    const real = kit.runFfmpeg.bind(kit);
    // The substitute MIX (a still image as video input) fails every time: nothing to show.
    kit.runFfmpeg = async (args, opts) => {
      if (args.includes('-frames:v') && /\.img$/.test(args[args.indexOf('-i') + 1]!)) throw new Error('ffmpeg: broken image');
      return real(args, opts);
    };
    const ep = newEpisode();
    start(world, {}, kit);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const shots = listShotsOrdered(db, ep.id);
    const dropped = shots.filter((s) => s.warning === 'fallback_dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.status).toBe('READY');
    expect(playlist(ep.id)).toContain('#EXT-X-ENDLIST');
    expect((playlist(ep.id).match(/#EXTINF/g) ?? []).length).toBe(shots.length - 1);
  }, 40_000);
});

describe('item 3: a finished creation without URL or id is never bought again', () => {
  it('done without URL: waited on again by id (bounded), every video bought once, the film completes', async () => {
    const world = fakeMcpWorld({ noUrlOp: 'video', noUrlMax: 1 });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const vids = steps(ep.id).filter((s) => s.step === 'VIDEO');
    expect(vids.every((s) => s.status === 'DONE' && world.boughtFor(s.id) === 1)).toBe(true);
    expect([...world.creations.values()].filter((c) => c.op === 'video')).toHaveLength(vids.length);
  }, 40_000);

  it('never a URL: gives up with mcp_no_url without buying again; shots substituted; ledger = what was charged', async () => {
    const world = fakeMcpWorld({ noUrlOp: 'video' });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const vids = steps(ep.id).filter((s) => s.step === 'VIDEO');
    expect(vids.every((s) => s.outputMeta?.errorCode === 'mcp_no_url' && world.boughtFor(s.id) === 1)).toBe(true);
    expect(listShotsOrdered(db, ep.id).every((s) => s.warning === 'fallback_still')).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  it('the model drops the id but the tool result has it: the id comes from the tool result, nothing is bought twice', async () => {
    const world = fakeMcpWorld({ noIdInAnswerOp: 'video' });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const paid = steps(ep.id).filter((s) => PAID.includes(s.step));
    expect(paid.every((s) => s.status === 'DONE' && world.boughtFor(s.id) === 1)).toBe(true);
    expect(spentToday(db)).toBe(world.charged());
  }, 40_000);

  it('no id anywhere: mcp_submit_unknown, booked at the estimate, never bought again; the film completes', async () => {
    const world = fakeMcpWorld({ noIdAnywhereOp: 'video' });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const vids = steps(ep.id).filter((s) => s.step === 'VIDEO');
    expect(vids.every((s) => s.outputMeta?.errorCode === 'mcp_submit_unknown' && world.boughtFor(s.id) === 1)).toBe(true);
    expect(vids.every((s) => s.credits === s.estCredits)).toBe(true);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);
});

describe('item 3/4: a URL the tools never returned is not used', () => {
  it('an invented download URL is ignored: asked again by id, never downloaded, never bought again', async () => {
    const world = fakeMcpWorld({ inventUrlOp: 'video' });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const vids = steps(ep.id).filter((s) => s.step === 'VIDEO');
    expect(vids.every((s) => s.outputMeta?.errorCode === 'mcp_no_url' && world.boughtFor(s.id) === 1)).toBe(true);
    expect(world.fetched.some((u) => u.endsWith('/cr-video-999999'))).toBe(false);
  }, 40_000);

  it('downloads: text pages and playlists are refused (content type and first bytes)', () => {
    expect(() => checkContentType('text/html; charset=utf-8')).toThrow(/not a media file/);
    expect(() => checkContentType('application/vnd.apple.mpegurl')).toThrow();
    expect(() => checkContentType('video/mp4')).not.toThrow();
    expect(() => checkMediaBytes(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3'))).toThrow(/text document/);
    expect(() => checkMediaBytes(Buffer.from('  <!doctype html>'))).toThrow();
    expect(() => checkMediaBytes(Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]))).not.toThrow();
    expect(() => checkMediaBytes(Buffer.from('\x89PNG\r\n', 'latin1'))).not.toThrow();
  });
});

describe('item 4: what one launch buys is bounded and read from the tool results', () => {
  it('an extra generating call (injection / model error) kills the launch, books it, pauses the film for the admin', async () => {
    const world = fakeMcpWorld({ extra: { video: 1 } });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'PAUSED_NEEDS_HUMAN', 30_000);
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('needs_mcp_violation');
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING'));
    // Each killed launch made one extra video at most (the call that was seen; two video launches can run at once), and
    // the ledger covers it.
    const rogue = [...world.creations.values()].filter((c) => c.rogue);
    const killed = world.launches.filter((l) => l.killed).length;
    expect(killed).toBeGreaterThanOrEqual(1);
    expect(rogue.length).toBe(killed);
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
    // Nothing more is launched while the film waits for the admin.
    const n = world.pLaunches().length;
    await new Promise((r) => setTimeout(r, 150));
    expect(world.pLaunches().length).toBe(n);
  }, 40_000);

  it('changed arguments (e.g. a longer video) are a violation too', async () => {
    const world = fakeMcpWorld({ tamper: { op: 'video', patch: { duration: 30 } } });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'PAUSED_NEEDS_HUMAN', 30_000);
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('needs_mcp_violation');
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING'));
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  }, 40_000);

  it('the ledger follows the prices in the tool results, not the estimate or the model (prices 2x, the model says half)', async () => {
    const world = fakeMcpWorld({ priceFactor: 2, modelCreditsFactor: 0.5 });
    const ep = newEpisode();
    start(world, { MAX_CREDITS_PER_EPISODE: '20000' });
    await until(() => statusOf(ep.id) === 'COMPLETED' || statusOf(ep.id).startsWith('PAUSED'), 30_000);
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING'));
    // charged_over_estimate may pause it (x2 > 2x+50 is false for most steps); either way the ledger is exact.
    expect(spentToday(db)).toBe(world.charged());
  }, 40_000);

  it('a launch that dies after its tool calls ran: the ids are read from the stream, nothing is unknown or re-bought', async () => {
    const world = fakeMcpWorld({ crashAfterToolsOp: 'video', crashTimes: 2 });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const paid = steps(ep.id).filter((s) => PAID.includes(s.step));
    expect(paid.every((s) => s.status === 'DONE' && world.boughtFor(s.id) === 1)).toBe(true);
    expect(paid.some((s) => s.outputMeta?.errorCode === 'mcp_submit_unknown')).toBe(false);
  }, 40_000);

  it('every launch uses stream-json, --verbose and --max-turns', async () => {
    const world = fakeMcpWorld();
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    for (const l of world.pLaunches()) {
      expect(l.args.slice(2, 7)).toEqual(['--output-format', 'stream-json', '--verbose', '--max-turns', l.args[6]]);
      expect(Number(l.args[6])).toBeLessThanOrEqual(l.kind === 'submit' ? 11 : 8);
    }
  }, 40_000);

  it('stream parsing: the real CLI shape (fixture), id/credit extraction, argument matching', () => {
    const calls: string[] = [];
    const w = new StreamWatcher((c) => (calls.push(c.name), null), () => {});
    const text = readFileSync(FIXTURE, 'utf8');
    for (let i = 0; i < text.length; i += 37) w.feed(text.slice(i, i + 37)); // arbitrary chunk boundaries
    w.end();
    expect(calls).toEqual(['StructuredOutput']);
    expect(w.state.calls[0]!.result).toBe('Structured output provided successfully');
    expect(w.state.result?.structured_output).toEqual({ ok: true });
    expect(extractCreationId('{"creation":{"identifier":"abc-123","status":"processing"}}')).toBe('abc-123');
    expect(extractCreationId('{"a":{"identifier":"x1"},"b":{"identifier":"x2"}}')).toBeNull(); // ambiguous
    expect(extractCreationId('not json')).toBeNull();
    expect(extractCredits('{"creations":[{"identifier":"a","credits":5},{"identifier":"b","credits":240}]}', 'b')).toBe(240);
    expect(extractCredits('{"creation":{"identifier":"a"}}')).toBeNull();
    expect(appearsIn('https://x.cdnpk.net/a?b=1&c=2', '{"url":"https:\\/\\/x.cdnpk.net\\/a?b=1\\u0026c=2"}')).toBe(true);
    expect(sameArgs({ duration: 6, keyframes: { start: { url: 'i' } } }, { keyframes: { start: { url: 'i' } }, duration: '6' })).toBe(true);
    expect(sameArgs({ duration: 6 }, { duration: 30 })).toBe(false);
    expect(sameArgs({ count: 1 }, { count: 1, variations: 4 })).toBe(false);
  });
});

describe('item 6: cancel or delete after a submit books what was bought; nothing new starts', () => {
  it('cancel while 8 videos render: every submitted creation is in the ledger and the day cap; no launch after cancel', async () => {
    const world = fakeMcpWorld({ delays: { video: 8000 } });
    const ep = newEpisode();
    start(world);
    await until(() => steps(ep.id).filter((s) => s.step === 'VIDEO' && s.remoteRef).length >= 4, 30_000);
    cancelEpisode(db, ep.id);
    const n = world.pLaunches().length;
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING'));
    await new Promise((r) => setTimeout(r, 200));
    expect(world.pLaunches().length).toBe(n);
    // What the fake Magnific charges for everything created (videos finish later, after the cancel) is booked.
    const created = [...world.creations.values()];
    const booked = spentToday(db);
    expect(booked).toBeGreaterThanOrEqual(created.reduce((t, c) => t + c.credits, 0));
    // Booked once: the step credits add up to the ledger.
    expect(steps(ep.id).reduce((t, s) => t + s.credits, 0)).toBe(booked);
    expect(getEpisode(db, ep.id)!.spentCredits).toBe(booked);
  }, 40_000);

  it('delete books a pending submit whose outcome is unknown before the rows go (the ledger outlives them)', () => {
    const ep = newEpisode();
    const s = createStep(db, { episodeId: ep.id, shotId: null, step: 'REF_IMAGE', subject: 'c1', attempt: 0, inputHash: 'h', provider: 'x', estCredits: 50, estUsdMicros: 0 });
    checkpointStep(db, s.id, { meta: { mcpSubmitPending: 0, mcpToolCalled: true } });
    const s2 = createStep(db, { episodeId: ep.id, shotId: null, step: 'REF_IMAGE', subject: 'c2', attempt: 0, inputHash: 'h2', provider: 'x', estCredits: 50, estUsdMicros: 0 });
    checkpointStep(db, s2.id, { meta: { mcpSubmitPending: 0, mcpToolCalled: false } }); // the stream showed no call
    db.run("UPDATE episodes SET status = 'CANCELLED' WHERE id = ?", ep.id);
    deleteEpisode(db, tmp.dir, ep.id);
    expect(spentToday(db)).toBe(50);
  });
});
