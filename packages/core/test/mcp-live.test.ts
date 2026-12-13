import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { recordSpend, spentToday } from '../src/db/repos/creditSpend';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { listLlmCalls, mcpLaunchCounts } from '../src/db/repos/llmCalls';
import { listShotsOrdered } from '../src/db/repos/shots';
import { listStepsByEpisode } from '../src/db/repos/steps';
import type { Env } from '../src/env';
import { estimate, mcpFilmRange } from '../src/cost/estimate';
import { createMediaKit } from '../src/media/ffmpeg';
import { mixShot } from '../src/media/mix';
import { profileFor } from '../src/media/profile';
import { mcpArgs, mcpEnv } from '../src/providers/magnific-mcp/cli';
import { checkDownloadUrl, realFetcher } from '../src/providers/magnific-mcp/fetcher';
import { voiceFor } from '../src/providers/magnific-mcp/tools';
import { buildExecutor } from '../src/providers/registry';
import { qualityProfileFromEnv } from '../src/quality';
import { ActionError, confirmCost, createFromBrief, resumeEpisode, retryShot } from '../src/runner/actions';
import { episodeDir } from '../src/runner/files';
import { Runner } from '../src/runner/runner';
import { loadFixtureScreenplay } from '../src/screenplay/fixtures';
import { fakeMcpKit, fakeMcpWorld, type FakeMcpOptions } from './fake-mcp';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * Live pipeline (Magnific MCP) with a fake `claude` and a fake Magnific world: nothing is spawned for real, nothing is
 * downloaded, no credit is spent. Covers batching, parallelism, resume after restart, unknown submit outcome, auth
 * expiry, usage limit, budget gates, SPLIT with 4/6/8 s, and the mix.
 */

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;
const ASSETS = fileURLToPath(new URL('../../../docs/assets/mcp-test/', import.meta.url));

let tmp: ReturnType<typeof tempDir>;
let db: Db;
let env: Env;
const runners: Runner[] = [];

const LIVE = { PROVIDER_MODE: 'live', COST_CONFIRM: 'auto', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' } as const;

beforeEach(() => {
  tmp = tempDir('serial-mcp-');
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

function start(world: ReturnType<typeof fakeMcpWorld>, over: Record<string, string> = {}, kit = fakeMcpKit()) {
  env = testEnv({ ...LIVE, ...over });
  const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit, batchWindowMs: 15 });
  const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
  runners.push(runner);
  runner.start();
  return { runner, kit, executor };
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

describe('live pipeline (fake Magnific)', () => {
  it('a trailer completes: one screenplay call, batched submits and waits, remote_ref on every paid step, credits recorded once', async () => {
    const world = fakeMcpWorld();
    const ep = newEpisode();
    const { kit } = start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    // Auto-confirmed (estimate within both caps): no admin needed.
    expect(getEpisode(db, ep.id)!.costConfirmedAt).not.toBeNull();
    const all = steps(ep.id);
    const paid = all.filter((s) => ['REF_IMAGE', 'START_FRAME', 'VIDEO', 'VOICE', 'SFX', 'LIPSYNC'].includes(s.step));
    expect(paid.length).toBeGreaterThan(30);
    expect(paid.every((s) => s.status === 'DONE' && s.remoteRef?.startsWith('cr-'))).toBe(true);
    // Every creation was submitted exactly once.
    expect(paid.every((s) => world.submitsOf(s.id) === 1)).toBe(true);
    expect(world.creations.size).toBe(paid.length);
    // Batching: far fewer launches than remote steps x 2.
    const submits = world.launches.filter((l) => l.kind === 'submit');
    const waits = world.launches.filter((l) => l.kind === 'wait');
    expect(submits.length).toBeLessThan(paid.length);
    expect(Math.max(...submits.map((l) => l.keys!.length))).toBeGreaterThan(1);
    expect(Math.max(...waits.map((l) => l.ids!.length))).toBeGreaterThan(1);
    // Credits: what the fake Magnific charged = step credits = episode spend = today's ledger.
    const charged = [...world.creations.values()].reduce((t, c) => t + c.credits, 0);
    expect(paid.reduce((t, s) => t + s.credits, 0)).toBe(charged);
    expect(getEpisode(db, ep.id)!.spentCredits).toBe(charged);
    expect(spentToday(db)).toBe(charged);
    // Launches are recorded as mcp:* rows (admin counters).
    const counts = mcpLaunchCounts(db, '');
    expect(counts.submits).toBe(submits.length);
    expect(counts.waits).toBe(waits.length);
    expect(listLlmCalls(db, ep.id).filter((r) => r.purpose === 'screenplay.trailer')).toHaveLength(1);
    // MIX: dialogue shots use the lip-sync file, the original voice from t=0 and the SFX; narration keeps the lead-in.
    const mixes = kit.calls.filter((a) => a.includes('-frames:v'));
    expect(mixes).toHaveLength(listShotsOrdered(db, ep.id).length);
    const dlg = mixes.filter((a) => a.some((x) => x.endsWith('lipsync.mp4')));
    expect(dlg.length).toBeGreaterThan(0);
    expect(dlg.every((a) => a.includes(a.find((x) => x.endsWith('voice.wav'))!) && a.join(' ').includes('adelay=0:all=1') && a.some((x) => x.endsWith('sfx.src')))).toBe(true);
    const narr = mixes.filter((a) => a.some((x) => x.endsWith('voice.wav')) && !a.some((x) => x.endsWith('lipsync.mp4')));
    expect(narr.every((a) => a.join(' ').includes('adelay=300:all=1'))).toBe(true);
    // Start frames used the character images as `image` references and the full description verbatim.
    const img = [...world.creations.values()].find((c) => c.op === 'image' && Array.isArray(c.args.references));
    expect(img).toBeDefined();
    expect((img!.args.references as { type: string }[])[0]!.type).toBe('image');
    // Every clip is 4, 6 or 8 s; videos use Veo 3.1 Lite 720p without sound, from the start frame id.
    const vids = [...world.creations.values()].filter((c) => c.op === 'video');
    expect(vids.every((v) => [4, 6, 8].includes(Number(v.args.duration)) && v.args.slug === 'google-veo3_1-lite' && v.args.withSoundEffects === false)).toBe(true);
    expect(vids.every((v) => String((v.args.keyframes as { start: { url: string } }).start.url).startsWith('cr-image-'))).toBe(true);
    expect(existsSync(join(episodeDir(tmp.dir, ep.id), 'hls', 'playlist.m3u8'))).toBe(true);
  });

  it('parallel: the wall time of a trailer is close to the longest chain, not the sum of all steps', async () => {
    const delays = { image: 250, video: 500, voice: 150, sfx: 150, lipsync: 250 };
    const world = fakeMcpWorld({ delays });
    const ep = newEpisode();
    const t0 = Date.now();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 60_000);
    const wall = Date.now() - t0;
    const shots = listShotsOrdered(db, ep.id).length;
    // Longest chain: character image -> start frame -> video -> lip-sync (+ voice/SFX in parallel).
    const chain = delays.image * 2 + delays.video + delays.lipsync;
    const sum = shots * (delays.image + delays.video + delays.voice + delays.sfx) + delays.lipsync * 3 + delays.image * 2;
    expect(wall).toBeLessThan(chain * 2.5);
    expect(wall).toBeLessThan(sum / 3);
  }, 60_000);

  it('restart while waiting: the stored creation ids are waited on, nothing is submitted twice', async () => {
    const world = fakeMcpWorld({ delays: { video: 400 } });
    const ep = newEpisode();
    const first = start(world);
    // The crash point is controlled: a video is waiting and NO submit launch is in flight. (A crash during a submit is
    // the "unknown outcome" case, tested below; leaving it to chance made this test fail in loaded full runs.)
    await until(() => steps(ep.id).some((s) => s.step === 'VIDEO' && s.remoteRef && s.status === 'RUNNING') && world.submitsInFlight() === 0);
    first.runner.crash(); // the process dies; the lock is reused by the test's second runner
    runners.splice(runners.indexOf(first.runner), 1);
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    const paid = steps(ep.id).filter((s) => s.remoteRef);
    expect(paid.every((s) => world.submitsOf(s.id) === 1)).toBe(true);
    expect(world.creations.size).toBe(paid.length);
    expect(spentToday(db)).toBe(world.charged());
  });

  it('a submit launch with an unknown outcome is never repeated: booked at its estimate, the shot is substituted, the film completes', async () => {
    let hung = false;
    const world = fakeMcpWorld({
      intercept: (l) => {
        if (l.kind === 'submit' && !hung && l.items.some((i) => i.tool === 'mcp__magnific__video_generate')) {
          hung = true;
          return { hang: true };
        }
        return undefined;
      },
    });
    const ep = newEpisode();
    const first = start(world);
    await until(() => hung && steps(ep.id).some((s) => s.step === 'VIDEO' && s.outputMeta?.mcpSubmitPending === 0), 5000);
    first.runner.stop(); // server restart during the submit call
    runners.splice(runners.indexOf(first.runner), 1);
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 20_000);
    const failedVideo = steps(ep.id).find((s) => s.step === 'VIDEO' && s.status === 'FAILED')!;
    expect(failedVideo.outputMeta?.errorCode).toBe('mcp_submit_unknown');
    expect(world.submitsOf(failedVideo.id)).toBe(1);
    // The creation may exist: it is booked at its estimate (once), so the caps count it.
    expect(failedVideo.credits).toBe(failedVideo.estCredits);
    const shot = listShotsOrdered(db, ep.id).find((s) => s.id === failedVideo.shotId)!;
    expect(shot.status).toBe('READY');
    expect(shot.warning).toMatch(/^fallback_/);
    // The admin can still retry such a shot only through the admin route; nothing here bought anything twice.
    expect(steps(ep.id).filter((s) => s.remoteRef).every((s) => world.submitsOf(s.id) === 1)).toBe(true);
  });

  it('Magnific login expired -> PAUSED_NEEDS_HUMAN needs_mcp_auth with the fix; resume continues (errored steps stay unknown, never re-bought)', async () => {
    let expired = true;
    const world = fakeMcpWorld({ intercept: (l) => (l.kind === 'submit' && expired ? { errorKind: 'auth', reason: 'Authentication required' } : undefined) });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'PAUSED_NEEDS_HUMAN');
    const e = getEpisode(db, ep.id)!;
    expect(e.pauseCode).toBe('needs_mcp_auth');
    expect(e.pauseReason).toMatch(/run `claude`.*\/mcp.*magnific/);
    // Re-check 2 finding B: a tool error is not "nothing was created". Every step whose tool was called keeps its marker
    // and is booked at its estimate (whether it answered with the error or its launch was stopped by the pause).
    // The pause aborts the other launches asynchronously: read the steps once every launch has settled.
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING') && world.submitsInFlight() === 0);
    const called = steps(ep.id).filter((s) => world.submitsOf(s.id) > 0);
    expect(called.length).toBeGreaterThan(0);
    expect(called.every((s) => s.outputMeta?.mcpSubmitPending === 0)).toBe(true);
    // Booked at the estimate when its tool_use was seen; an item the pause stopped before its call is not booked.
    const wrong = called.filter((s) => s.credits !== (s.outputMeta?.mcpToolCalled === false ? 0 : s.estCredits));
    expect(wrong.map((s) => ({ step: s.step, status: s.status, credits: s.credits, est: s.estCredits, meta: s.outputMeta }))).toEqual([]);
    expect(called.some((s) => s.outputMeta?.mcpToolCalled === true)).toBe(true);
    expired = false;
    resumeEpisode(db, ep.id);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    for (const s of called) {
      expect(world.submitsOf(s.id)).toBe(1);
      expect(steps(ep.id).find((x) => x.id === s.id)!.outputMeta?.errorCode).toBe('mcp_submit_unknown');
    }
    expect(spentToday(db)).toBeGreaterThanOrEqual(world.charged());
  });

  it('Claude usage limit during a wait -> PAUSED_RATE_LIMIT; resume waits on the same ids', async () => {
    let limited = 0;
    const world = fakeMcpWorld({
      intercept: (l) =>
        l.kind === 'wait' && limited++ === 2
          ? { envelope: { type: 'result', is_error: true, api_error_status: 429, result: 'Claude AI usage limit reached|1765555200' }, code: 1 }
          : undefined,
    });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'PAUSED_RATE_LIMIT');
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('rate_limit');
    resumeEpisode(db, ep.id);
    await until(() => statusOf(ep.id) === 'COMPLETED');
    const paid = steps(ep.id).filter((s) => s.remoteRef);
    expect(paid.every((s) => world.submitsOf(s.id) === 1)).toBe(true);
  });

  it('budget: over the film cap the film waits for the admin (no auto-confirm, nothing spent)', async () => {
    const world = fakeMcpWorld();
    const ep = newEpisode();
    start(world, { MAX_CREDITS_PER_EPISODE: '3000' });
    await until(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM' && getEpisode(db, ep.id)!.pauseCode === 'over_film_cap');
    await new Promise((r) => setTimeout(r, 50));
    expect(statusOf(ep.id)).toBe('AWAITING_COST_CONFIRM');
    expect(world.pLaunches()).toHaveLength(0);
  });

  it('budget: the daily cap holds a film for the admin, pauses it mid-run (budget_day) and refuses new films without numbers', async () => {
    const world = fakeMcpWorld();
    const est = estimate(loadFixtureScreenplay(60), qualityProfileFromEnv(testEnv({ ...LIVE }))).total.credits;
    // Spent earlier today: only est - 1500 credits are left, so the film does not confirm itself.
    recordSpend(db, { episodeId: null, stepId: null, step: 'VIDEO', credits: 15_000 - (est - 1500) });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'AWAITING_COST_CONFIRM' && getEpisode(db, ep.id)!.pauseCode === 'over_day_cap');
    expect(world.pLaunches()).toHaveLength(0);
    // The admin confirms anyway: the run-time gate stops it before the day cap is crossed.
    confirmCost(db, env, tmp.dir, ep.id, true);
    runners[0]!.wake();
    await until(() => statusOf(ep.id) === 'PAUSED_BUDGET', 30_000);
    expect(getEpisode(db, ep.id)!.pauseCode).toBe('budget_day');
    await until(() => steps(ep.id).every((s) => s.status !== 'RUNNING'));
    expect(spentToday(db)).toBeLessThanOrEqual(15_000);
    let err: unknown = null;
    try {
      createFromBrief(db, env, { ...sampleEpisodeInput(env, 60), targetSec: 60 }, { sessionId: 's' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).code).toBe('try_later');
    expect((err as Error).message).not.toMatch(/\d{3,}/); // no numbers for visitors
  }, 40_000);

  it('SPLIT with 4/6/8 s: a line needing more than 7.3 s splits; children are timed from their own voices', async () => {
    const world = fakeMcpWorld({ voiceWps: 1.5 });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const all = listShotsOrdered(db, ep.id);
    const kids = all.filter((s) => s.parentShotId);
    expect(kids.length).toBeGreaterThan(0);
    expect(all.every((s) => s.status === 'READY' && [4, 6, 8].includes(s.finalSec!))).toBe(true);
    // The split parent's VOICE was paid once; each child voiced its own half.
    const voices = [...world.creations.values()].filter((c) => c.op === 'voice');
    expect(voices.length).toBe(all.filter((s) => s.kind !== 'silent').length + kids.length / 2);
    // Charges of the replaced parent (its rows are gone) still reach the ledger and the film's spend.
    const charged = [...world.creations.values()].reduce((t, c) => t + c.credits, 0);
    expect(spentToday(db)).toBe(charged);
    expect(getEpisode(db, ep.id)!.spentCredits).toBe(charged);
  }, 40_000);

  it('a failing wait CALL keeps the creation ids: nothing is bought twice', async () => {
    const world = fakeMcpWorld({ waitToolError: (n) => n % 3 === 0 });
    const ep = newEpisode();
    start(world);
    // The film always ends now (a shot that fails for good is substituted, item 1).
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const paid = steps(ep.id).filter((x) => x.remoteRef);
    expect(paid.every((x) => world.submitsOf(x.id) === 1)).toBe(true);
    expect(world.creations.size).toBe(paid.length);
  }, 40_000);

  it('prices reported at submit: in-flight gates count only what is not charged yet (no false budget pause)', async () => {
    const world = fakeMcpWorld({ creditsAtSubmit: true, delays: { video: 300 } });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED' || statusOf(ep.id) === 'PAUSED_BUDGET', 30_000);
    expect(statusOf(ep.id)).toBe('COMPLETED');
    // Re-check 2 finding C: a price in the submit answer may raise a booking, never lower it below the estimate (here the
    // voices: 0.2/char charged, 0.25/char estimated). Each creation is booked at max(estimate, reported price).
    const est = new Map(steps(ep.id).map((s) => [s.id, s.estCredits]));
    expect(spentToday(db)).toBe([...world.creations.values()].reduce((t, c) => t + Math.max(est.get(c.key) ?? 0, c.credits), 0));
  }, 40_000);

  it('no price reported: each finished paid step is charged its estimate, so the caps never run blind', async () => {
    const world = fakeMcpWorld({ noCredits: true });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    const paid = steps(ep.id).filter((x) => x.remoteRef);
    expect(paid.every((x) => x.outputMeta?.mcpCreditsAssumed === true && x.credits === x.estCredits)).toBe(true);
    expect(spentToday(db)).toBe(paid.reduce((t, x) => t + x.estCredits, 0));
  }, 40_000);

  it('waiting is capped by time, not launches: a video 10x slower than images is fine; over the cap Retry waits again', async () => {
    const world = fakeMcpWorld({ delays: { image: 20, voice: 20, sfx: 20, video: 200, lipsync: 20 } });
    const ep = newEpisode();
    start(world);
    await until(() => statusOf(ep.id) === 'COMPLETED', 30_000);
    expect(steps(ep.id).some((x) => x.outputMeta?.errorCode === 'mcp_wait_limit')).toBe(false);

    runners.splice(0).forEach((r) => r.stop());
    const slow = fakeMcpWorld({ delays: { video: 2500 } });
    const ep2 = newEpisode();
    start(slow, { MCP_MAX_WAIT_SEC: '1' });
    await until(() => steps(ep2.id).some((x) => x.outputMeta?.errorCode === 'mcp_wait_limit'), 30_000);
    await until(() => steps(ep2.id).every((x) => x.status !== 'RUNNING'));
    runners.splice(0).forEach((r) => r.stop());
    start(slow); // default cap again
    for (const sh of listShotsOrdered(db, ep2.id).filter((x) => x.status === 'FAILED')) retryShot(db, sh.id);
    runners[0]!.wake();
    await until(() => statusOf(ep2.id) === 'COMPLETED', 30_000);
    expect(steps(ep2.id).filter((x) => x.remoteRef).every((x) => slow.submitsOf(x.id) === 1)).toBe(true);
  }, 60_000);

  it('a film created before live mode (mock estimate) runs no paid step', async () => {
    const world = fakeMcpWorld();
    const ep = createEpisode(db, sampleEpisodeInput(testEnv(), 60)); // mock profile, no Magnific pipeline
    start(world);
    await until(() => steps(ep.id).some((x) => x.outputMeta?.errorCode === 'profile_not_live'), 20_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(world.pLaunches()).toHaveLength(0);
  });
});

describe('MCP adapter pieces', () => {
  it('exact flag set, env allowlist, no secrets, refuses non-magnific tools', () => {
    const args = mcpArgs({ prompt: 'Submit x', schema: { type: 'object' }, model: 'sonnet', mcpConfigPath: '/tmp/x/mcp.json', allowedTools: ['mcp__magnific__images_generate'], maxTurns: 4 });
    expect(args).toEqual([
      '-p', 'Submit x', '--output-format', 'stream-json', '--verbose', '--max-turns', '4', '--json-schema', '{"type":"object"}', '--model', 'sonnet', '--restricted',
      '--strict-mcp-config', '--mcp-config', '/tmp/x/mcp.json', '--tools', '', '--allowedTools', 'mcp__magnific__images_generate',
      '--no-session-persistence',
    ]);
    expect(args).not.toContain('--safe-mode');
    expect(() => mcpArgs({ prompt: 'x', schema: {}, model: 's', mcpConfigPath: 'm', allowedTools: ['Bash'], maxTurns: 4 })).toThrow();
    process.env.ANTHROPIC_API_KEY = 'secret';
    const e = mcpEnv(testEnv());
    delete process.env.ANTHROPIC_API_KEY;
    expect(Object.keys(e).sort()).toEqual(expect.arrayContaining(['CLAUDE_CODE_DISABLE_ADVISOR_TOOL', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS']));
    expect(Object.keys(e).every((k) => ['HOME', 'PATH', 'USER', 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CONFIG_DIR'].includes(k))).toBe(true);
  });

  it('downloads: https only, allowlisted hosts (subdomains too); the real fetcher refuses to run under Vitest', async () => {
    expect(checkDownloadUrl('https://cdn.cdnpk.net/a.mp4').hostname).toBe('cdn.cdnpk.net');
    expect(checkDownloadUrl('https://magnific.com/x').hostname).toBe('magnific.com');
    expect(() => checkDownloadUrl('http://cdnpk.net/a')).toThrow(/https/);
    expect(() => checkDownloadUrl('https://evil.example/cdnpk.net')).toThrow(/allowlist/);
    expect(() => checkDownloadUrl('https://cdnpk.net.evil.example/a')).toThrow(/allowlist/);
    expect(() => checkDownloadUrl('https://user:pw@cdnpk.net/a')).toThrow(/credentials/);
    await expect(realFetcher('https://cdnpk.net/a', join(tmp.dir, 'x'))).rejects.toThrow(/Vitest/);
  });

  it('voices: one stable Romanian voice per character, by gender and age', () => {
    const c = (gender: 'female' | 'male', ageGroup: 'young' | 'adult' | 'older') => ({ id: 'c1', name: 'X', visualDescription: 'x', gender, ageGroup });
    expect(voiceFor(c('male', 'older'), 0)).toBe(189);
    expect(voiceFor(c('male', 'young'), 1)).toBe(190);
    expect(voiceFor(c('female', 'adult'), 0)).toBe(1197);
    expect(voiceFor(c('female', 'adult'), 1)).toBe(1460);
    expect(voiceFor(c('male', 'adult'), 2)).toBe(voiceFor(c('male', 'adult'), 2));
  });

  it('estimate: Magnific prices (60 / 40 per s / 0.25 per char / 5 per s / 5 per s) and the trailer range', () => {
    const q = qualityProfileFromEnv(testEnv({ ...LIVE }));
    expect(q.pipeline).toBe('magnific-mcp');
    const e = estimate(loadFixtureScreenplay(60), q);
    const line = (s: string) => e.lines.find((l) => l.step === s)!;
    expect(line('START_FRAME').credits).toBe(8 * 60);
    expect(line('VIDEO').credits).toBe(60 * 40);
    // SFX starts before TIMING: voiced shots buy 8 s, silent shots their own length.
    const shotsFx = loadFixtureScreenplay(60).chunks.flatMap((c) => c.shots);
    expect(line('SFX').credits).toBe(shotsFx.reduce((t, x) => t + (x.kind === 'silent' ? x.durationSec : 8) * 5, 0));
    expect(line('LIPSYNC').credits).toBe(22 * 5);
    expect(e.total.credits).toBeLessThan(5000);
    expect(e.worstCase.credits).toBeGreaterThan(e.total.credits);
    const r = mcpFilmRange(60);
    expect(r.low).toBeLessThan(r.high);
    expect(r.high).toBeLessThan(5000);
    // mock and hybrid estimates are unchanged by the live table
    expect(qualityProfileFromEnv(testEnv()).pipeline).toBeUndefined();
  });
});

describe('MIX on the real first-test files (real ffmpeg)', () => {
  it.skipIf(!HAS_FFMPEG)('dialogue: lip-synced video + ORIGINAL voice from t=0 + ducked SFX, HLS profile; silent: SFX only', async () => {
    const kit = createMediaKit({ concurrency: 2 });
    const dir = join(tmp.dir, 'mix');
    mkdirSync(dir);
    const voice = join(dir, 'voice.wav');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', join(ASSETS, 'voice-elevenlabs.mp3'), '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', voice]);
    const profile = profileFor('16:9');
    const dlg = join(dir, 'dlg.ts');
    await mixShot(kit, { video: join(ASSETS, 'video-lipsync.mp4'), voice, voiceDelayMs: 0, sfx: join(ASSETS, 'sfx-ambience.mp3'), finalSec: 6, profile, out: dlg });
    const silent = join(dir, 'silent.ts');
    await mixShot(kit, { video: join(ASSETS, 'video-veo-raw.mp4'), sfx: join(ASSETS, 'sfx-ambience.mp3'), finalSec: 6, profile, out: silent });
    // Speech starts where the voice file starts (~0.17 s), i.e. in sync with the lips.
    const sd = spawnSync('ffmpeg', ['-hide_banner', '-i', dlg, '-af', 'silencedetect=n=-35dB:d=0.15', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const end = Number(/silence_end: ([\d.]+)/.exec(sd)?.[1] ?? 0);
    expect(end).toBeLessThan(0.3);
    const probe = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_streams', silent], { encoding: 'utf8' }).stdout);
    expect(probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio')).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
    expect(readFileSync(silent).length).toBeGreaterThan(10_000);
  }, 60_000);
});
