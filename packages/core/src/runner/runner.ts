import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/client';
import { nowIso } from '../db/client';
import { applyChunkEvent, createChunk, listChunks, type Chunk } from '../db/repos/chunks';
import {
  applyEpisodeEvent,
  getEpisode,
  nextQueued,
  slotHolder,
  updateEpisode,
  type Episode,
} from '../db/repos/episodes';
import { insertEvent } from '../db/repos/events';
import { getSetting, setSetting } from '../db/repos/settings';
import {
  applyShotEvent,
  createShot,
  getShot,
  listShotsByChunk,
  listShotsOrdered,
  splitShot,
  type Shot,
} from '../db/repos/shots';
import { insertLlmCall } from '../db/repos/llmCalls';
import { recordSpend, spentToday } from '../db/repos/creditSpend';
import { bookCredits, bookOutstanding } from '../cost/ledger';
import {
  applyStepEvent,
  createStep,
  findStep,
  getStep,
  addStepCredits,
  checkpointStep,
  inFlightCreditsAll,
  inFlightEstimate,
  listDoneSteps,
  listShotSteps,
  listOpenSteps,
  listStepsByEpisode,
  type Step,
} from '../db/repos/steps';
import { playThresholdMs, syncPlaylist, type SourceSegment } from '../media/hls';
import { readySegments } from '../media/segments';
import { MAX_SPEECH_MS, MAX_SPLIT_DEPTH, planTiming, splitLine } from '../media/timing';
import { spokenText } from '../providers/mock/media';
import { frameCharacterIds } from '../providers/magnific-mcp/tools';
import type { ShotSpec } from '../screenplay/schema';
import type { Env } from '../env';
import { estimate } from '../cost/estimate';
import { FALLBACK_SUBJECT, type StepExecutor } from '../providers/registry';
import { NeedsHumanError, PermanentStepError, RateLimitError, StepInterruptedError } from '../providers/types';
import { readScreenplayFile } from '../screenplay/read';
import type { EventRow } from '../db/client';
import { isDroppedShot, type ShotStatus } from '../state/shot';
import type { StepName } from '../state/step';
import { autoConfirmCost, expireCostWait } from './actions';
import { episodeDir } from './files';
import { acquireLock, type Lock } from './lock';

/** Automatic retries for ordinary step errors before the shot is marked FAILED (PLAN section 5). */
export const MAX_AUTO_RETRIES = 2;

type Category = 'audio' | 'images' | 'videos' | 'lipsync' | 'local';

const STEP_CATEGORY: Record<StepName, Category> = {
  SCREENPLAY: 'local',
  REF_IMAGE: 'images',
  VOICE: 'audio',
  START_FRAME: 'images',
  END_FRAME: 'images',
  VIDEO: 'videos',
  LIPSYNC: 'lipsync',
  QA: 'local',
  MIX: 'local',
  SFX: 'audio',
};

/** Steps run for a shot while it is in a given stage. PENDING and TIMING have no provider step. */
function stepsForStage(status: ShotStatus, endFrame: boolean, parallel = false): StepName[] {
  switch (status) {
    case 'VOICE':
      return ['VOICE'];
    case 'IMAGES':
      return endFrame ? ['START_FRAME', 'END_FRAME'] : ['START_FRAME'];
    case 'VIDEO':
      return ['VIDEO'];
    case 'LIPSYNC':
      return ['LIPSYNC'];
    case 'QA':
      return ['QA'];
    case 'MIX':
      // Parallel pipeline: the SFX (started with the shot) must be DONE before MIX runs.
      return parallel ? ['SFX', 'MIX'] : ['MIX'];
    default:
      return [];
  }
}

/**
 * Shots at the front of the film whose steps may use every slot of a category; later shots leave
 * min(FRONT_SHOTS, capacity - 1) slots free for them (owner requirement 2026-12-12: the film starts as early as possible).
 */
export const FRONT_SHOTS = 2;

/** Shot stages in pipeline order, to tell whether a step's own stage is still ahead. */
const STAGE_ORDER: ShotStatus[] = ['PENDING', 'VOICE', 'TIMING', 'IMAGES', 'VIDEO', 'LIPSYNC', 'QA', 'MIX', 'READY'];
const before = (a: ShotStatus, b: ShotStatus) => STAGE_ORDER.indexOf(a) < STAGE_ORDER.indexOf(b);

function costFields(c: { credits: number; usdMicros: number }): { estCredits: number; estUsdMicros: number } {
  return { estCredits: c.credits, estUsdMicros: c.usdMicros };
}

export function inputHash(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export type RunnerOptions = {
  db: Db;
  env: Env;
  dataDir: string;
  executor: StepExecutor;
  /** Tick interval in ms (default 1000). */
  intervalMs?: number;
  /** Skip the file lock (only for tests that manage the lock themselves). */
  skipLock?: boolean;
  /** A lock already acquired by the caller (the server takes it before opening the database). */
  lock?: Lock;
  log?: (msg: string) => void;
};

export class Runner {
  private readonly db: Db;
  private readonly env: Env;
  private readonly dataDir: string;
  private readonly executor: StepExecutor;
  private readonly intervalMs: number;
  private readonly log: (msg: string) => void;
  private lock: Lock | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wakeScheduled = false;
  private ticking = false;
  private stopped = true;
  /** Running steps: category (concurrency), episode and the controller that aborts the step at once. */
  private readonly inFlight = new Map<string, { cat: Category; episodeId: string; controller: AbortController; shotId?: string | null }>();
  /** The first FRONT_SHOTS unfinished shots of the generating episode (recomputed every pass). */
  private front = new Set<string>();
  /** Per category: how many front shots still have a step of it to start (only those slots are held back). */
  private frontNeeds = new Map<Category, number>();
  private readonly onEvent = (row: EventRow) => {
    this.abortIfStopped(row);
    this.syncOnEnd(row);
    this.wake();
  };

  constructor(private readonly opts: RunnerOptions) {
    this.db = opts.db;
    this.env = opts.env;
    this.dataDir = opts.dataDir;
    this.executor = opts.executor;
    this.intervalMs = opts.intervalMs ?? 1000;
    this.log = opts.log ?? (() => {});
  }

  /** Acquire the lock, recover interrupted steps, start the loop. Throws LockHeldError if another runner holds it. */
  start(): void {
    if (this.opts.lock) this.lock = this.opts.lock;
    else if (!this.opts.skipLock) this.lock = acquireLock(this.dataDir);
    this.stopped = false;
    this.recover();
    this.syncAllMedia();
    this.db.bus.on('event', this.onEvent);
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
    this.wake();
  }

  /** Stop the loop and release the lock. In-flight results that arrive later are ignored. */
  stop(): void {
    this.halt();
    this.lock?.release();
    this.lock = null;
  }

  /** Test helper: behave as if the process died (no cleanup, the lock file stays). */
  crash(): void {
    this.halt();
  }

  private halt(): void {
    this.stopped = true;
    for (const f of this.inFlight.values()) f.controller.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.bus.off('event', this.onEvent);
    this.inFlight.clear();
  }

  get isPaused(): boolean {
    return getSetting(this.db, 'runner_paused') === '1';
  }

  pauseAll(): void {
    this.db.tx(() => {
      setSetting(this.db, 'runner_paused', '1');
      insertEvent(this.db, { type: 'runner.state', payload: { paused: true } });
    });
  }

  resumeAll(): void {
    this.db.tx(() => {
      setSetting(this.db, 'runner_paused', '0');
      insertEvent(this.db, { type: 'runner.state', payload: { paused: false } });
    });
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Cancel (and the FAIL that ends an episode) abort its running steps at once; a running `claude` is killed. */
  private abortIfStopped(row: EventRow): void {
    if (row.type !== 'episode.status' || !row.episode_id) return;
    let to: unknown;
    try {
      to = (JSON.parse(row.payload) as { to?: unknown }).to;
    } catch {
      return;
    }
    if (to !== 'CANCELLED' && to !== 'FAILED') return;
    // Item 6: whatever may have been bought is booked before the launches are killed (cancelEpisode does it too).
    this.safe(() => void bookOutstanding(this.db, row.episode_id!));
    this.abortEpisode(row.episode_id);
  }

  /** Abort every running step of an episode (also called before an episode is deleted). */
  abortEpisode(episodeId: string): void {
    for (const f of this.inFlight.values()) if (f.episodeId === episodeId) f.controller.abort();
  }

  /** COMPLETE and CANCEL (from a route) close the playlist: ENDLIST is written after the status commit. */
  private syncOnEnd(row: EventRow): void {
    if (row.type !== 'episode.status' || !row.episode_id) return;
    let to: unknown;
    try {
      to = (JSON.parse(row.payload) as { to?: unknown }).to;
    } catch {
      return;
    }
    if (to !== 'COMPLETED' && to !== 'CANCELLED') return;
    const id = row.episode_id;
    setImmediate(() => {
      if (!this.stopped) this.safe(() => this.syncMedia(id));
    });
  }

  /** Boot: the playlist is a pure function of the DB, so a crash between commit and write heals here. */
  private syncAllMedia(): void {
    if (!this.executor.rendersMedia) return;
    const ids = this.db.all<{ id: string }>("SELECT DISTINCT episode_id AS id FROM shots WHERE status = 'READY'");
    for (const { id } of ids) this.safe(() => this.syncMedia(id));
  }

  /**
   * READY prefix (chunk idx, shot idx) -> playlist + `media.updated` + playable (amendment 1). Without media files
   * (file-less executor) only `playableAt` is set, from the planned/final durations.
   */
  syncMedia(episodeId: string): void {
    const ep = getEpisode(this.db, episodeId);
    if (!ep) return;
    const shots = listShotsOrdered(this.db, episodeId);
    // READY prefix in film order; a shot given up and left out (item 1) has no segment (shared with the captions).
    const prefix: SourceSegment[] = readySegments(this.db, episodeId).map((s) => ({ shotId: s.shot.id, source: s.source, durationMs: s.durationMs }));
    const ended = ep.status === 'COMPLETED' || ep.status === 'CANCELLED';
    const expectedMs = shots.reduce((t, s) => t + (isDroppedShot(s) ? 0 : (s.finalSec ?? s.plannedSec) * 1000), 0);
    let available = prefix;
    let written = true;
    if (this.executor.rendersMedia) {
      const r = syncPlaylist(episodeDir(this.dataDir, episodeId), prefix, ended);
      available = prefix.slice(0, r.segments);
      written = r.written;
    }
    const availableMs = available.reduce((t, s) => t + s.durationMs, 0);
    this.db.tx(() => {
      const cur = getEpisode(this.db, episodeId);
      if (!cur) return;
      if (this.executor.rendersMedia && written && available.length > 0) {
        insertEvent(this.db, {
          episodeId,
          type: 'media.updated',
          payload: { id: episodeId, availableMs, expectedMs, segments: available.length, ended: ended && available.length === prefix.length },
        });
      }
      if (!cur.playableAt && availableMs > 0 && availableMs >= playThresholdMs(cur.targetSec, this.env.FIRST_PLAY_THRESHOLD_SEC)) {
        updateEpisode(this.db, episodeId, { playableAt: nowIso() });
        insertEvent(this.db, { episodeId, type: 'episode.status', payload: { id: episodeId, playable: true } });
      }
    });
  }

  wake(): void {
    if (this.stopped || this.wakeScheduled) return;
    this.wakeScheduled = true;
    setImmediate(() => {
      this.wakeScheduled = false;
      this.tick();
    });
  }

  /** Boot recovery (PLAN section 5): RUNNING steps without remote_ref go back to PENDING. */
  private recover(): void {
    for (const s of listOpenSteps(this.db)) {
      if (s.status === 'RUNNING') {
        // With a remote_ref the step keeps it: the next run only waits on that creation (never submits again).
        applyStepEvent(this.db, s.id, 'RESET');
        this.log(`recovered step ${s.step} ${s.id} -> PENDING${s.remoteRef ? ' (resumes waiting on its remote job)' : ''}`);
      }
    }
  }

  /** One scheduling pass. Synchronous: all decisions are made against SQLite, executors run async. */
  tick(): void {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      if (this.isPaused) return;
      let holder = slotHolder(this.db);
      if (!holder) {
        const next = nextQueued(this.db);
        if (next) holder = applyEpisodeEvent(this.db, next.id, 'START_SCRIPT');
      }
      if (!holder) return;
      if (holder.status === 'AWAITING_COST_CONFIRM') holder = this.runCostWait(holder);
      if (!holder) return;
      if (holder.status === 'SCRIPTING') this.runScripting(holder);
      else if (holder.status === 'GENERATING') this.runGenerating(holder);
    } catch (e) {
      this.log(`tick error: ${(e as Error).stack ?? String(e)}`);
    } finally {
      this.ticking = false;
    }
  }

  // ---------- scripting ----------

  private runScripting(ep: Episode): void {
    const key = { episodeId: ep.id, shotId: null, step: 'SCREENPLAY' as const, attempt: 0 };
    let step = findStep(this.db, key);
    if (!step) {
      step = createStep(this.db, {
        ...key,
        inputHash: inputHash({ prompt: ep.prompt, genre: ep.genre, style: ep.visualStyle, target: ep.targetSec }),
        provider: this.executor.provider,
        ...costFields(this.executor.estimate({ episode: ep, shot: null, step: { step: 'SCREENPLAY' } })),
      });
    }
    if (step.status === 'DONE') {
      this.finishScripting(ep);
      return;
    }
    if (step.status === 'FAILED') {
      const code = typeof step.outputMeta?.errorCode === 'string' ? step.outputMeta.errorCode : 'screenplay_failed';
      applyEpisodeEvent(this.db, ep.id, 'FAIL', { error: step.error ?? 'The screenplay could not be generated.', errorCode: code });
      return;
    }
    if (step.status === 'PENDING') this.launch(ep, null, step);
  }

  private finishScripting(ep: Episode): void {
    const dir = episodeDir(this.dataDir, ep.id);
    const spPath = join(dir, 'screenplay.json');
    // Never substitute another screenplay: an unreadable or invalid file fails the episode with a readable error.
    const read = readScreenplayFile(spPath);
    if (!read.ok) {
      applyEpisodeEvent(this.db, ep.id, 'FAIL', { error: read.error, errorCode: read.code });
      return;
    }
    const sp = read.screenplay;
    const est = estimate(sp, ep.qualityProfile, { mock: this.env.PROVIDER_MODE === 'mock' });
    this.db.tx(() => {
      if (listChunks(this.db, ep.id).length === 0) {
        for (const c of sp.chunks) {
          const chunk = createChunk(this.db, { episodeId: ep.id, idx: c.idx, act: c.act });
          c.shots.forEach((s, i) => createShot(this.db, { episodeId: ep.id, chunkId: chunk.id, idx: (i + 1) * 1000, spec: s }));
        }
      }
      updateEpisode(this.db, ep.id, {
        title: ep.title ?? sp.title,
        styleBible: sp.styleBible,
        characters: sp.characters,
        estCredits: est.total.credits,
        estUsdMicros: est.total.usdMicros,
      });
      insertEvent(this.db, {
        episodeId: ep.id,
        type: 'cost.updated',
        payload: { id: ep.id, estCredits: est.total.credits, estUsdMicros: est.total.usdMicros, mock: est.mock },
      });
      applyEpisodeEvent(this.db, ep.id, 'SCRIPT_DONE');
    });
  }

  /**
   * Waiting for the cost approval (owner correction 2026-12-12): no paid provider -> confirmed automatically (also heals
   * films that were already waiting before a restart); otherwise the admin decides, and after COST_CONFIRM_TIMEOUT_MIN
   * the film fails with `cost_confirm_timeout` so the next queued film gets the slot.
   */
  private runCostWait(ep: Episode): Episode | undefined {
    const confirmed = autoConfirmCost(this.db, this.env, this.dataDir, ep.id);
    if (confirmed) {
      this.log(`episode ${ep.id}: cost confirmed automatically (no paid provider active)`);
      return confirmed;
    }
    if (expireCostWait(this.db, this.env, ep.id, Date.now())) {
      this.log(`episode ${ep.id}: cost approval timed out after ${this.env.COST_CONFIRM_TIMEOUT_MIN} min`);
      queueMicrotask(() => this.wake());
      return undefined;
    }
    return ep;
  }

  // ---------- generating ----------

  private runGenerating(ep: Episode): void {
    // Nothing paid runs before the cost confirmation.
    if (!ep.costConfirmedAt) return;
    const chunks = listChunks(this.db, ep.id);
    const open = chunks.find((c) => c.status !== 'READY');
    if (!open) {
      // Re-check 2 finding D: every shot was given up and left out (nothing survived): the film FAILED with a reason,
      // never COMPLETED with 0 segments (and no playlist is written: syncPlaylist writes none for an empty list).
      if (this.executor.rendersMedia && !listShotsOrdered(this.db, ep.id).some((s) => s.status === 'READY' && !isDroppedShot(s))) {
        applyEpisodeEvent(this.db, ep.id, 'FAIL', {
          error: 'No shot of this film could be made (every shot failed and none could be replaced by a still frame).',
          errorCode: 'no_shots',
        });
        return;
      }
      const now = nowIso();
      applyEpisodeEvent(this.db, ep.id, 'COMPLETE', { completedAt: now, playableAt: ep.playableAt ?? now });
      // ENDLIST in the same synchronous turn as the status commit: no reader (API, SSE, test) can see COMPLETED with an
      // open playlist (the deferred syncOnEnd used to leave a window of one event-loop phase). A crash between the two
      // heals at boot (syncAllMedia).
      this.safe(() => this.syncMedia(ep.id));
      return;
    }
    let chunk: Chunk = open;
    if (chunk.status === 'FAILED') return;
    if (chunk.status === 'PENDING') {
      const prev = chunks.find((c) => c.idx === chunk.idx - 1) ?? null;
      if (prev && prev.status !== 'READY') return; // strict chunk order
      chunk = applyChunkEvent(this.db, chunk.id, 'START');
    }
    if (chunk.status !== 'GENERATING') return;
    if (this.executor.parallel) this.runRefImages(ep);
    const shots = listShotsByChunk(this.db, chunk.id);
    if (shots.length > 0 && shots.every((s) => s.status === 'READY')) {
      this.assembleChunk(ep, chunk, shots);
      return;
    }
    const ordered = listShotsOrdered(this.db, ep.id);
    const seqs = new Map(ordered.map((s) => [s.id, s.seq]));
    // The earliest unfinished shots get reserved slots (the film starts with its first ready segment).
    const frontShots = ordered.filter((s) => s.status !== 'READY' && s.status !== 'FAILED').slice(0, FRONT_SHOTS);
    this.front = new Set(frontShots.map((s) => s.id));
    this.frontNeeds = this.frontNeedsOf(ep, frontShots);
    for (const shot of shots) {
      const fresh = getEpisode(this.db, ep.id);
      if (!fresh || fresh.status !== 'GENERATING') return; // paused/cancelled mid-pass (e.g. budget)
      const place = { shotDir: join(episodeDir(this.dataDir, ep.id), `chunk_${chunk.idx}`, `shot_${shot.id}`), seq: seqs.get(shot.id) ?? 1 };
      if (shot.status === 'FAILED' && this.degrades) {
        if (this.substituteShot(fresh, shot, place)) this.syncMedia(ep.id);
        continue;
      }
      if (this.advanceShot(fresh, shot, place) === 'ready') this.syncMedia(ep.id);
    }
  }

  /**
   * Character images (parallel pipeline): one REF_IMAGE step per character that appears in a shot, launched first;
   * they gate the start frames that show that character (a failed one is skipped, the frame goes without it).
   */
  private runRefImages(ep: Episode): void {
    // Earliest-needed first: shots in film order, each shot's primary character first, then the others in frame (a
    // start frame waits for all of its characters' images).
    const need: string[] = [];
    for (const sh of listShotsOrdered(this.db, ep.id)) for (const c of frameCharacterIds(sh.spec)) if (!need.includes(c)) need.push(c);
    const byId = new Map((ep.characters ?? []).map((c) => [c.id, c]));
    for (const c of need.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x)) {
      const key = { episodeId: ep.id, shotId: null, step: 'REF_IMAGE' as const, subject: c.id, attempt: 0 };
      let step = findStep(this.db, key);
      if (!step) {
        step = createStep(this.db, {
          ...key,
          inputHash: inputHash({ step: 'REF_IMAGE', c, sb: ep.styleBible }),
          provider: this.executor.provider,
          ...costFields(this.executor.estimate({ episode: ep, shot: null, step: { step: 'REF_IMAGE' } })),
        });
      }
      if (step.status === 'PENDING' && !this.launch(ep, null, step)) return;
    }
  }

  /** Front shots that still have a step of each provider category to start (local steps hold nothing back). */
  private frontNeedsOf(ep: Episode, shots: Shot[]): Map<Category, number> {
    const needs = new Map<Category, number>();
    for (const sh of shots) {
      const names: StepName[] = ['START_FRAME', 'VIDEO'];
      if (sh.spec.kind !== 'silent') names.push('VOICE');
      if (sh.spec.kind === 'dialogue') names.push('LIPSYNC');
      if (this.executor.parallel) names.push('SFX');
      const cats = new Set<Category>();
      for (const name of names) {
        const st = findStep(this.db, { episodeId: ep.id, shotId: sh.id, step: name, attempt: sh.attempt });
        if (st && st.status !== 'PENDING') continue; // started, done, skipped or failed: nothing to hold for it
        if (st && this.inFlight.has(st.id)) continue;
        cats.add(STEP_CATEGORY[name]);
      }
      for (const c of cats) needs.set(c, (needs.get(c) ?? 0) + 1);
    }
    return needs;
  }

  /**
   * A start frame waits until the images of ALL its characters are settled (Nano Banana 2 Lite takes one reference per
   * character, 2026-12-13). Only open REF_IMAGE steps hold it: a DONE, FAILED or SKIPPED one never does, and a
   * character without a REF_IMAGE step (unknown id) is not waited for, so nothing can block a film for good.
   */
  private waitsForRef(episodeId: string, shot: Shot): boolean {
    const open = this.openRefs(episodeId);
    return frameCharacterIds(shot.spec).some((id) => open.has(id));
  }

  /** Character ids whose REF_IMAGE is still open (start frames showing them wait). */
  private openRefs(episodeId: string): Set<string> {
    return new Set(
      listStepsByEpisode(this.db, episodeId)
        .filter((s) => s.step === 'REF_IMAGE' && s.status !== 'DONE' && s.status !== 'FAILED' && s.status !== 'SKIPPED')
        .map((s) => s.subject),
    );
  }

  /** Chunk READY with its real duration (MIX outputs); playable is decided per shot in syncMedia (amendment 1). */
  private assembleChunk(ep: Episode, chunk: Chunk, shots: Shot[]): void {
    const mixMs = new Map<string, number>();
    for (const s of listDoneSteps(this.db, ep.id, 'MIX')) {
      const ms = Number(s.outputMeta?.durationMs ?? NaN);
      if (s.shotId && Number.isFinite(ms)) mixMs.set(s.shotId, ms);
    }
    const durationMs = shots.reduce((t, s) => t + (isDroppedShot(s) ? 0 : (mixMs.get(s.id) ?? (s.finalSec ?? s.plannedSec) * 1000)), 0);
    this.db.tx(() => {
      applyChunkEvent(this.db, chunk.id, 'ASSEMBLE');
      applyChunkEvent(this.db, chunk.id, 'READY', { durationMs });
    });
  }

  /**
   * REVIEW-PIPELINE item 1 (Magnific pipeline only; the mock pipelines keep a FAILED shot for a manual Retry): a shot
   * that failed for good never strands the film. Once none of its steps is running, a free substitute is mixed (its own
   * start frame or the previous good frame held still, its voice as narration, its SFX); if that is impossible the
   * shot is dropped. Either way it becomes READY with a `fallback_*` warning the admin sees (the error stays), the
   * film still ends with ENDLIST and frees the slot. Nothing is bought. Returns true when the shot became READY.
   */
  private get degrades(): boolean {
    return !!this.executor.parallel && !!this.executor.rendersMedia;
  }

  private substituteShot(ep: Episode, shot: Shot, place: { shotDir: string; seq: number }): boolean {
    const own = listShotSteps(this.db, shot.id);
    if (own.some((s) => this.inFlight.has(s.id) && s.subject !== FALLBACK_SUBJECT)) return false; // let them settle
    const key = { episodeId: ep.id, shotId: shot.id, step: 'MIX' as const, subject: FALLBACK_SUBJECT, attempt: shot.attempt };
    let step = findStep(this.db, key);
    if (!step) {
      step = createStep(this.db, {
        ...key,
        inputHash: inputHash({ step: 'MIX', fallback: true, spec: shot.spec, attempt: shot.attempt }),
        provider: this.executor.provider,
        estCredits: 0,
        estUsdMicros: 0,
      });
    }
    const give = (warning: 'fallback_still' | 'fallback_dropped') => {
      applyShotEvent(this.db, shot.id, 'SUBSTITUTE', { warning });
      this.log(`shot ${shot.id} (${place.seq}) given up: ${warning} (${shot.error ?? 'no detail'})`);
      return true;
    };
    if (step.status === 'DONE') return give('fallback_still');
    if (step.status === 'FAILED') return give('fallback_dropped');
    if (step.status === 'PENDING') this.launch(ep, shot, step, place);
    return false;
  }

  /** A still image already paid for, for a substitute: the previous good start frame, else any, else a character image. */
  private fallbackImage(ep: Episode, shot: Shot): string | undefined {
    const all = listStepsByEpisode(this.db, ep.id).filter((s) => s.status === 'DONE' && s.outputPath && existsSync(s.outputPath));
    const seqOf = new Map(listShotsOrdered(this.db, ep.id).map((s) => [s.id, s.seq]));
    const mine = seqOf.get(shot.id) ?? 0;
    const frames = all
      .filter((s) => s.step === 'START_FRAME' && s.shotId && s.shotId !== shot.id)
      .sort((a, b) => (seqOf.get(b.shotId!) ?? 0) - (seqOf.get(a.shotId!) ?? 0));
    const prev = frames.find((s) => (seqOf.get(s.shotId!) ?? 0) < mine) ?? frames[frames.length - 1];
    const ref = all.find((s) => s.step === 'REF_IMAGE' && shot.spec.characters.includes(s.subject)) ?? all.find((s) => s.step === 'REF_IMAGE');
    return (prev ?? ref)?.outputPath ?? undefined;
  }

  /** Moves a shot as far as it can go now. Returns 'ready' when it became READY in this call. */
  private advanceShot(ep: Episode, shot0: Shot, place: { shotDir: string; seq: number }): 'ready' | void {
    let shot: Shot | undefined = shot0;
    for (let guard = 0; guard < 20 && shot; guard++) {
      if (shot.status === 'READY') return guard > 0 ? 'ready' : undefined;
      if (shot.status === 'FAILED') return;
      if (shot.status === 'PENDING') {
        shot = applyShotEvent(this.db, shot.id, 'ADVANCE');
        continue;
      }
      if (shot.status === 'TIMING') {
        shot = this.timeShot(ep, shot, place.shotDir);
        continue;
      }
      const names = stepsForStage(shot.status, ep.qualityProfile.endFrame, this.executor.parallel);
      let allDone = true;
      for (const name of names) {
        if (name === 'MIX' && !allDone) continue; // MIX waits for the SFX of the shot
        const key = { episodeId: ep.id, shotId: shot.id, step: name, attempt: shot.attempt };
        let step = findStep(this.db, key);
        if (!step) {
          // finalSec joins the input of the steps whose output length depends on it.
          const timed = name === 'VIDEO' || name === 'LIPSYNC' || name === 'MIX' ? { finalSec: shot.finalSec } : {};
          step = createStep(this.db, {
            ...key,
            inputHash: inputHash({ step: name, spec: shot.spec, q: ep.qualityProfile, attempt: shot.attempt, ...timed }),
            provider: this.executor.provider,
            ...costFields(this.executor.estimate({ episode: ep, shot, step: { step: name } })),
          });
        }
        if (step.status === 'DONE' && this.executor.rendersMedia && step.outputPath && !existsSync(step.outputPath)) {
          step = applyStepEvent(this.db, step.id, 'REDO'); // output file lost: run it again
        }
        if (step.status === 'DONE' || step.status === 'SKIPPED') continue;
        allDone = false;
        if (step.status === 'PENDING') {
          if (name === 'START_FRAME' && this.executor.parallel && this.waitsForRef(ep.id, shot)) continue;
          if (!this.launch(ep, shot, step, place)) return;
        }
      }
      // Stage steps first (voices are on the critical path), then the steps that may start early.
      if (this.executor.parallel && !this.launchEager(ep, shot, place)) return;
      if (!allDone) return;
      // Mock QA always passes; real QA (Phase 5) decides ADVANCE vs QA_FAIL here.
      shot = applyShotEvent(this.db, shot.id, 'ADVANCE');
    }
  }

  /**
   * Parallel pipeline: START_FRAME (after the shot's character images) and SFX start as soon as the shot exists, while
   * VOICE and TIMING run; when the shot reaches their stage they are usually DONE already. Returns false when the
   * episode was paused by a gate.
   */
  private launchEager(ep: Episode, shot: Shot, place: { shotDir: string; seq: number }): boolean {
    const eager: { name: StepName; stage: ShotStatus }[] = [
      { name: 'START_FRAME', stage: 'IMAGES' },
      { name: 'SFX', stage: 'MIX' },
    ];
    for (const { name, stage } of eager) {
      if (!before(shot.status, stage)) continue;
      if (name === 'START_FRAME' && this.waitsForRef(ep.id, shot)) continue;
      const key = { episodeId: ep.id, shotId: shot.id, step: name, attempt: shot.attempt };
      let step = findStep(this.db, key);
      if (!step) {
        step = createStep(this.db, {
          ...key,
          inputHash: inputHash({ step: name, spec: shot.spec, q: ep.qualityProfile, attempt: shot.attempt }),
          provider: this.executor.provider,
          ...costFields(this.executor.estimate({ episode: ep, shot, step: { step: name } })),
        });
      }
      if (step.status === 'PENDING' && !this.launch(ep, shot, step, place)) return false;
    }
    return true;
  }

  /**
   * TIMING (PLAN section 8, PLAN-PHASE3 C1): dialogue/narration take the DONE VOICE step's measured length; silent
   * shots and file-less executors keep the planned length. Too long -> SPLIT into two children (at most twice deep),
   * a single clause -> FAILED `line_too_long` (amendment 3). Returns the shot to keep advancing, or undefined.
   */
  private timeShot(ep: Episode, shot: Shot, shotDir: string): Shot | undefined {
    const keep = () => applyShotEvent(this.db, shot.id, 'ADVANCE', { finalSec: shot.plannedSec });
    if (shot.kind === 'silent' || !this.executor.rendersMedia) return keep();
    const voice =
      findStep(this.db, { episodeId: ep.id, shotId: shot.id, step: 'VOICE', attempt: shot.attempt }) ??
      listStepsByEpisode(this.db, ep.id).find((s) => s.shotId === shot.id && s.step === 'VOICE' && s.status === 'DONE');
    const ms = Number(voice?.status === 'DONE' ? voice.outputMeta?.durationMs : NaN);
    if (!Number.isFinite(ms)) return keep();
    const plan = planTiming(ms);
    if (plan !== 'split') return applyShotEvent(this.db, shot.id, 'ADVANCE', { finalSec: plan });
    const text = spokenText(shot.spec) ?? '';
    const parts = splitLine(text);
    const depth = shot.spec.splitDepth ?? 0;
    if (!parts || depth >= MAX_SPLIT_DEPTH) {
      applyShotEvent(this.db, shot.id, 'FAIL', {
        error: `line_too_long: the line needs ${(ms / 1000).toFixed(1)} s of speech and cannot be split further (max ${(MAX_SPEECH_MS / 1000).toFixed(1)} s per shot).`,
      });
      return undefined;
    }
    const specs: ShotSpec[] = parts.map((part, i) => {
      const spec: ShotSpec = { ...shot.spec, id: `${shot.spec.id}.${i + 1}`, durationSec: 4, splitDepth: depth + 1 };
      if (spec.kind === 'dialogue') spec.dialogue = [{ ...shot.spec.dialogue[0]!, line: part }];
      else spec.narration = part;
      delete spec.mockFail;
      if (i % 2 === 1) spec.framingNote = 'Alternate framing (reverse angle or tighter crop) to hide the cut.';
      else delete spec.framingNote;
      return spec;
    });
    splitShot(this.db, shot.id, specs);
    this.safe(() => rmSync(shotDir, { recursive: true, force: true }));
    this.wake();
    return undefined;
  }

  // ---------- step execution ----------

  private capacity(cat: Category): number {
    switch (cat) {
      case 'audio':
        return this.env.CONCURRENCY_AUDIO;
      case 'images':
        return this.env.CONCURRENCY_IMAGES;
      case 'videos':
        return this.env.CONCURRENCY_VIDEOS;
      case 'lipsync':
        return this.env.CONCURRENCY_LIPSYNC;
      case 'local':
        return 4;
    }
  }

  private usesBrowser(cat: Category): boolean {
    const p = this.env.providers;
    return (cat === 'images' && p.image === 'magnific-chrome') || (cat === 'videos' && p.video === 'magnific-chrome');
  }

  /** Start a PENDING step if limits allow. Returns false when the episode was paused (stop the pass). */
  private launch(ep: Episode, shot: Shot | null, step: Step, place?: { shotDir: string; seq: number }): boolean {
    if (this.inFlight.has(step.id)) return true;
    const cat = STEP_CATEGORY[step.step];
    const running = [...this.inFlight.values()].map((f) => f.cat);
    if (running.filter((c) => c === cat).length >= this.capacity(cat)) return true;
    // Priority to the earliest shots: a step of a later shot may not take the slots reserved for the front shots
    // (otherwise later, simpler shots fill every video slot while shot 1 is still on its voice or start frame, and
    // the first segment waits for a whole later clip). Episode-level steps (character images) count as front.
    if (shot && !this.front.has(shot.id)) {
      // Only as many slots as the front shots will still ask for in this category (none once they are past it), so
      // the parallelism stays maximal (DECISIONS "paralelism maxim").
      const reserve = Math.min(this.frontNeeds.get(cat) ?? 0, this.capacity(cat) - 1);
      // Every running step counts (a front step in flight holds its own slot); the free ones a front shot will still
      // need stay free for it.
      const busy = running.filter((c) => c === cat).length;
      if (busy >= this.capacity(cat) - reserve) return true;
    }
    if (this.usesBrowser(cat)) {
      const browserRunning = running.filter((c) => this.usesBrowser(c)).length;
      if (browserRunning >= this.env.CONCURRENCY_BROWSER) return true;
    }
    const priorFailures = Number(step.outputMeta?.failures ?? 0);
    const dir = episodeDir(this.dataDir, ep.id);
    // Budget gate before every step (PLAN section 5), in the same transaction that starts it:
    // spent + estimates of steps already in flight + this step's estimate, for credits and USD.
    const started = this.db.tx(() => {
      const cur = getEpisode(this.db, ep.id);
      if (!cur) return null;
      const flight = inFlightEstimate(this.db, ep.id);
      const credits = cur.spentCredits + flight.credits + step.estCredits;
      const usd = cur.spentUsdMicros + flight.usdMicros + step.estUsdMicros;
      // A step that already has a remote job only waits on it: nothing new is bought, no gate.
      // The free substitute of a failed shot (item 1) buys nothing either.
      const free = step.subject === FALLBACK_SUBJECT && step.estCredits === 0;
      const over = step.remoteRef || free ? null : (this.overCap(credits, usd) ?? this.overDayCap(step.estCredits));
      if (over) {
        if (cur.status === 'GENERATING' || cur.status === 'SCRIPTING') {
          applyEpisodeEvent(this.db, ep.id, 'PAUSE_BUDGET', { pauseReason: over.detail, pauseCode: over.code });
        }
        return null;
      }
      return applyStepEvent(this.db, step.id, 'START', { provider: this.executor.provider });
    });
    if (!started) return false;
    const controller = new AbortController();
    this.inFlight.set(step.id, { cat, episodeId: ep.id, controller, shotId: shot?.id ?? null });
    const remote = this.remoteContext(ep, shot, started);
    const token = this; // completions from a stopped runner are ignored
    this.executor
      .run({
        episode: ep,
        shot,
        step: started,
        priorFailures,
        episodeDir: dir,
        shotDir: place?.shotDir,
        seq: place?.seq,
        signal: controller.signal,
        shouldStop: () => this.shouldStop(ep.id),
        onProgress: (p) => this.safe(() => insertEvent(this.db, { episodeId: ep.id, type: 'screenplay.progress', payload: { id: ep.id, ...p } })),
        onLlmCall: (rec) => this.safe(() => insertLlmCall(this.db, ep.id, rec)),
        ...remote,
      })
      .then(
        (res) => {
          if (token.stopped || !this.inFlight.has(step.id)) return;
          this.inFlight.delete(step.id);
          if (started.step === 'SCREENPLAY') {
            const read = readScreenplayFile(join(dir, 'screenplay.json'));
            if (!read.ok) {
              this.onStepFailed(started, shot, priorFailures, new PermanentStepError(read.error, read.code), res);
              return;
            }
          }
          this.onStepDone(started, res.credits, res.usdMicros, res.outputPath, res.outputMeta);
        },
        (err: unknown) => {
          if (token.stopped || !this.inFlight.has(step.id)) return;
          this.inFlight.delete(step.id);
          this.onStepFailed(started, shot, priorFailures, err);
        },
      )
      .finally(() => this.wake());
    return true;
  }

  /** Checkpoint, charge recording and the remote ids a remote step needs (refs of the shot, character images). */
  private remoteContext(ep: Episode, shot: Shot | null, step: Step) {
    const refs: Partial<Record<StepName, string>> = {};
    let charRefs: Record<string, string> | undefined;
    if (shot) {
      const best = new Map<StepName, Step>();
      for (const s of listShotSteps(this.db, shot.id)) {
        if (s.status !== 'DONE' || !s.remoteRef) continue;
        const prev = best.get(s.step);
        if (!prev || s.attempt > prev.attempt) best.set(s.step, s);
      }
      for (const [k, v] of best) refs[k] = v.remoteRef!;
      if (step.step === 'START_FRAME') {
        charRefs = {};
        for (const s of listStepsByEpisode(this.db, ep.id)) {
          if (s.step === 'REF_IMAGE' && s.status === 'DONE' && s.remoteRef) charRefs[s.subject] = s.remoteRef;
        }
      }
    }
    return {
      refs,
      charRefs,
      fallbackImage: shot && step.subject === FALLBACK_SUBJECT ? this.fallbackImage(ep, shot) : undefined,
      checkpoint: (patch: { remoteRef?: string | null; meta?: Record<string, unknown> }) => {
        if (this.stopped) throw new StepInterruptedError();
        return checkpointStep(this.db, step.id, patch);
      },
      onCharge: (credits: number) => this.safe(() => this.charge(step, credits)),
      onViolation: (reason: string) => this.safe(() => this.onViolation(step.episodeId, reason)),
    };
  }

  /** A launch was killed for breaking its allowance (item 4): the film stops for the admin, whatever else happens. */
  private onViolation(episodeId: string, reason: string): void {
    this.log(`episode ${episodeId}: a claude -p launch was killed: ${reason}`);
    this.db.tx(() => {
      const ep = getEpisode(this.db, episodeId);
      if (ep && (ep.status === 'GENERATING' || ep.status === 'SCRIPTING')) {
        applyEpisodeEvent(this.db, episodeId, 'PAUSE_NEEDS_HUMAN', {
          pauseReason: `A Magnific launch was stopped by the app: ${reason}. Check the Magnific library and the ledger before resuming.`,
          pauseCode: 'needs_mcp_violation',
        });
      }
    });
  }

  /**
   * Records credits a provider reported as charged, at once and once: the step's credits, the episode's spend, the day
   * ledger (kept when the episode is deleted). Crossing a cap pauses the episode (running steps finish).
   */
  private charge(step: Step, credits: number): void {
    if (!Number.isFinite(credits) || Math.round(credits) === 0) return;
    this.db.tx(() => {
      bookCredits(this.db, step, credits);
      if (credits < 0) return; // a correction down never pauses
      const e2 = getEpisode(this.db, step.episodeId);
      if (e2 && (e2.status === 'GENERATING' || e2.status === 'SCRIPTING')) {
        const over = this.overCap(e2.spentCredits, e2.spentUsdMicros) ?? this.overDayCap(0);
        if (over) applyEpisodeEvent(this.db, e2.id, 'PAUSE_BUDGET', { pauseReason: over.detail, pauseCode: over.code });
      }
    });
  }

  /** Per-day cap (MAX_CREDITS_PER_DAY): actual spend today + estimates in flight + this step. */
  private overDayCap(stepCredits: number): { code: 'budget_day'; detail: string } | null {
    const committed = spentToday(this.db) + inFlightCreditsAll(this.db) + stepCredits;
    if (committed > this.env.MAX_CREDITS_PER_DAY && (stepCredits > 0 || spentToday(this.db) > this.env.MAX_CREDITS_PER_DAY)) {
      return {
        code: 'budget_day',
        detail: `The daily cap of ${this.env.MAX_CREDITS_PER_DAY} credits would be crossed (${committed} credits spent or committed today).`,
      };
    }
    return null;
  }

  /** A multi-call step stops before its next call when the episode is no longer running (user pause) or the runner paused. */
  private shouldStop(episodeId: string): boolean {
    if (this.stopped || this.isPaused) return true;
    const cur = getEpisode(this.db, episodeId);
    return !cur || (cur.status !== 'SCRIPTING' && cur.status !== 'GENERATING');
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log(`bookkeeping failed: ${(e as Error).message}`);
    }
  }

  /** Returns a code + English detail when credits or USD (micro-dollars) exceed the per-episode caps. */
  private overCap(credits: number, usdMicros: number): { code: 'budget_credits' | 'budget_usd'; detail: string } | null {
    if (credits > this.env.MAX_CREDITS_PER_EPISODE) {
      return {
        code: 'budget_credits',
        detail: `The cap of ${this.env.MAX_CREDITS_PER_EPISODE} credits would be crossed (${credits} credits committed).`,
      };
    }
    const usdCap = Math.round(this.env.MAX_USD_PER_EPISODE * 1_000_000);
    if (usdMicros > usdCap) {
      return {
        code: 'budget_usd',
        detail: `The cap of $${this.env.MAX_USD_PER_EPISODE.toFixed(2)} would be crossed ($${(usdMicros / 1e6).toFixed(4)} committed).`,
      };
    }
    return null;
  }

  private onStepDone(
    step: Step,
    credits: number,
    usdMicros: number,
    outputPath?: string,
    outputMeta?: Record<string, unknown>,
  ): void {
    try {
      this.db.tx(() => {
        const fresh = getStep(this.db, step.id);
        if (!fresh) return; // episode deleted meanwhile
        // `credits` are charges not reported through onCharge; credits already on the row (onCharge) stay.
        applyStepEvent(this.db, step.id, 'DONE', {
          credits: fresh.credits + credits,
          usdMicros: fresh.usdMicros + usdMicros,
          outputPath: outputPath ?? null,
          outputMeta: { ...(fresh.outputMeta ?? {}), ...(outputMeta ?? {}) },
        });
        if (credits > 0) recordSpend(this.db, { episodeId: step.episodeId, stepId: step.id, step: step.step, credits });
        const total = fresh.credits + credits;
        const epNow = getEpisode(this.db, step.episodeId);
        const activeNow = !!epNow && (epNow.status === 'GENERATING' || epNow.status === 'SCRIPTING');
        if (activeNow && step.estCredits === 0 && total > 0) {
          // Estimated free (e.g. Relax) but the provider charged (also when charged through onCharge): stop for the owner.
          applyEpisodeEvent(this.db, epNow!.id, 'PAUSE_NEEDS_HUMAN', {
            pauseReason: `Step ${step.step} was estimated free but cost ${total} credits. Check before resuming.`,
            pauseCode: 'charged_when_free',
          });
        } else if (activeNow && step.estCredits > 0 && total > 2 * step.estCredits + 50) {
          applyEpisodeEvent(this.db, epNow!.id, 'PAUSE_NEEDS_HUMAN', {
            pauseReason: `Step ${step.step} cost ${total} credits, far above its estimate of ${step.estCredits}. Check before resuming.`,
            pauseCode: 'charged_over_estimate',
          });
        }
        if (credits > 0 || usdMicros > 0) {
          const ep = getEpisode(this.db, step.episodeId);
          if (ep) {
            const e2 = updateEpisode(this.db, ep.id, {
              spentCredits: ep.spentCredits + credits,
              spentUsdMicros: ep.spentUsdMicros + usdMicros,
            });
            insertEvent(this.db, {
              episodeId: ep.id,
              type: 'cost.updated',
              payload: { id: ep.id, spentCredits: e2.spentCredits, spentUsdMicros: e2.spentUsdMicros },
            });
            const active = e2.status === 'GENERATING' || e2.status === 'SCRIPTING';
            if (active) {
              const over = this.overCap(e2.spentCredits, e2.spentUsdMicros) ?? this.overDayCap(0);
              if (over) applyEpisodeEvent(this.db, ep.id, 'PAUSE_BUDGET', { pauseReason: over.detail, pauseCode: over.code });
            }
          }
        }
      });
    } catch (e) {
      this.log(`step done handling failed: ${(e as Error).message}`);
    }
  }

  private onStepFailed(
    step: Step,
    shot: Shot | null,
    priorFailures: number,
    err: unknown,
    result?: { credits: number; usdMicros: number },
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.db.tx(() => {
        if (!getStep(this.db, step.id)) return;
        const ep = getEpisode(this.db, step.episodeId);
        if (err instanceof StepInterruptedError) {
          // Paused before the next call, or aborted (cancel/stop): not a failure; checkpoints are kept.
          const cur = getStep(this.db, step.id);
          if (cur?.status === 'RUNNING') applyStepEvent(this.db, step.id, 'RESET');
          return;
        }
        if (err instanceof RateLimitError || err instanceof NeedsHumanError) {
          applyStepEvent(this.db, step.id, 'RESET');
          if (err instanceof RateLimitError) setSetting(this.db, 'last_rate_limit_at', nowIso());
          if (ep && (ep.status === 'GENERATING' || ep.status === 'SCRIPTING')) {
            applyEpisodeEvent(this.db, ep.id, err instanceof RateLimitError ? 'PAUSE_RATE_LIMIT' : 'PAUSE_NEEDS_HUMAN', {
              pauseReason: message,
              pauseCode:
                err instanceof RateLimitError ? 'rate_limit' : err.reason === 'unknown' ? 'needs_human' : `needs_${err.reason}`,
            });
          }
          return;
        }
        const failures = priorFailures + 1;
        const freshMeta = getStep(this.db, step.id)?.outputMeta ?? step.outputMeta ?? {};
        applyStepEvent(this.db, step.id, 'FAIL', {
          error: message,
          outputMeta: {
            ...freshMeta,
            failures,
            ...(err instanceof PermanentStepError && err.code ? { errorCode: err.code } : {}),
          },
          ...(result ? { credits: (getStep(this.db, step.id)?.credits ?? 0) + result.credits, usdMicros: result.usdMicros } : {}),
        });
        const permanent = err instanceof PermanentStepError;
        if (!permanent && failures <= MAX_AUTO_RETRIES) {
          applyStepEvent(this.db, step.id, 'RETRY');
          return;
        }
        if (shot) {
          const cur = getShot(this.db, shot.id);
          if (cur && cur.status !== 'FAILED' && cur.status !== 'READY') {
            applyShotEvent(this.db, shot.id, 'FAIL', { error: message });
          }
        }
        // Episode-level step (screenplay) failures are handled by runScripting on the next tick.
      });
    } catch (e) {
      this.log(`step failure handling failed: ${(e as Error).message}`);
    }
  }
}
