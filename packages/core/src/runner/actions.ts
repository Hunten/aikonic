import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/client';
import { nowIso } from '../db/client';
import {
  applyEpisodeEvent,
  countQueued,
  createEpisode,
  deleteEpisodeRows,
  getEpisode,
  NotFoundError,
  updateEpisode,
  type Episode,
} from '../db/repos/episodes';
import { creationBlock, recordCreation, type CreationScope } from '../db/repos/creations';
import { insertEvent } from '../db/repos/events';
import { applyShotEvent, getShot, type Shot } from '../db/repos/shots';
import { applyStepEvent, listStepsByEpisode, type Step } from '../db/repos/steps';
import { bookOutstanding } from '../cost/ledger';
import type { Env } from '../env';
import { estimate, type Estimate } from '../cost/estimate';
import { qualityProfileFromEnv, usesMagnificMcp } from '../quality';
import { mcpFilmRange } from '../cost/estimate';
import { spentToday } from '../db/repos/creditSpend';
import { ScreenplaySchema, type Screenplay } from '../screenplay/schema';
import { canEpisode, type EpisodeEvent } from '../state/episode';
import { episodeDir, removeEpisodeDir } from './files';

/** Domain errors carry an HTTP-friendly code; the server maps them to 404/409. */
export class ActionError extends Error {
  constructor(
    public readonly code: 'not_found' | 'illegal_state' | 'queue_full' | 'over_cap' | 'not_acknowledged' | 'try_later',
    message: string,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

export type Brief = {
  prompt: string;
  genre: string;
  visualStyle: string;
  language: string;
  aspect: '16:9' | '9:16';
  targetSec: 60 | 600;
};

/** A creation limit (L1) is reached; the server answers 429 `create_limit_<scope>` with Retry-After. */
export class CreateLimitError extends Error {
  constructor(
    public readonly scope: CreationScope,
    public readonly limit: number,
    public readonly retryAfterSec: number,
  ) {
    super(`Creation limit reached (${scope}: ${limit}). Try again in ${retryAfterSec} s.`);
    this.name = 'CreateLimitError';
  }
}

export function creationLimitsFromEnv(env: Env) {
  return { perSessionHour: env.CREATE_LIMIT_PER_SESSION_HOUR, perHour: env.CREATE_LIMIT_PER_HOUR, perDay: env.CREATE_LIMIT_PER_DAY };
}

/**
 * Creates an episode for one site session. The creation limits are checked and the creation is recorded in the same
 * transaction, so parallel requests cannot pass the limit together; a refused request (limit, full queue, invalid
 * brief) records nothing.
 */
export function createFromBrief(db: Db, env: Env, brief: Brief, opts: { sessionId: string; now?: number }): Episode {
  const now = opts.now ?? Date.now();
  if (brief.targetSec !== 60) {
    // DECISIONS 2026-12-12 "trailere de 60 s": every new film is a 60-second trailer.
    throw new ActionError('illegal_state', 'Only 60-second trailers can be created.');
  }
  if (costGateRequired(env) && usesMagnificMcp(env)) {
    // Silent caps (no numbers for visitors): refuse when the day's budget cannot hold one more trailer.
    const need = mcpFilmRange(60).low;
    if (need > env.MAX_CREDITS_PER_EPISODE || spentToday(db, now) + need > env.MAX_CREDITS_PER_DAY) {
      throw new ActionError('try_later', 'No new film can start right now (budget). Try again later.');
    }
  }
  return db.tx(() => {
    const block = creationBlock(db, opts.sessionId, creationLimitsFromEnv(env), now);
    if (block) throw new CreateLimitError(block.scope, block.limit, block.retryAfterSec);
    if (countQueued(db) >= env.MAX_QUEUE_SIZE) {
      throw new ActionError('queue_full', `The queue is full (at most ${env.MAX_QUEUE_SIZE} waiting episodes).`);
    }
    const ep = createEpisode(db, { ...brief, qualityProfile: qualityProfileFromEnv(env) });
    recordCreation(db, opts.sessionId, now);
    return ep;
  });
}

function mustGet(db: Db, id: string): Episode {
  const ep = getEpisode(db, id);
  if (!ep) throw new ActionError('not_found', 'Episode not found.');
  return ep;
}

function guarded(db: Db, id: string, event: EpisodeEvent, extra?: (ep: Episode) => void): Episode {
  return db.tx(() => {
    const ep = mustGet(db, id);
    if (!canEpisode(ep.status, event)) {
      throw new ActionError('illegal_state', `This action is not possible in state ${ep.status}.`);
    }
    extra?.(ep);
    return applyEpisodeEvent(db, id, event);
  });
}

export function pauseEpisode(db: Db, id: string): Episode {
  return guarded(db, id, 'PAUSE_USER');
}

export function resumeEpisode(db: Db, id: string): Episode {
  return guarded(db, id, 'RESUME');
}

/** Cancel books every creation that may already exist (REVIEW-PIPELINE item 6) in the same transaction. */
export function cancelEpisode(db: Db, id: string): Episode {
  return guarded(db, id, 'CANCEL', (ep) => void bookOutstanding(db, ep.id));
}

/**
 * A manual retry re-arms a failed step with a fresh automatic-retry counter (`failures` 0) and a new `cycle`, which
 * gives each screenplay call a fresh budget of 3 invocations (PLAN-NEXT B10).
 */
function rearm(db: Db, s: Step): void {
  const meta = s.outputMeta ?? {};
  applyStepEvent(db, s.id, 'RETRY', { outputMeta: { ...meta, failures: 0, cycle: Number(meta.cycle ?? 0) + 1 } });
}

/** FAILED -> QUEUED; failed steps of the episode are re-armed so they run again. */
export function retryEpisode(db: Db, id: string): Episode {
  return guarded(db, id, 'RETRY', (ep) => {
    for (const s of listStepsByEpisode(db, ep.id)) if (s.status === 'FAILED') rearm(db, s);
  });
}

/**
 * FAILED shot -> PENDING. Its failed steps are re-armed; DONE steps are reused (idempotency ledger). A step that still
 * holds a creation id only waits on it again; the run-time gates (film and day caps) apply to anything new. Admin only
 * while a paid provider is active (the site route refuses, REVIEW-PIPELINE item 2).
 */
export function retryShot(db: Db, shotId: string): Shot {
  return db.tx(() => {
    const shot = getShot(db, shotId);
    if (!shot) throw new ActionError('not_found', 'Shot not found.');
    if (shot.status !== 'FAILED') throw new ActionError('illegal_state', `The shot has not failed (${shot.status}).`);
    for (const s of listStepsByEpisode(db, shot.episodeId)) {
      if (s.shotId === shotId && s.status === 'FAILED') rearm(db, s);
    }
    return applyShotEvent(db, shotId, 'RETRY');
  });
}

export function readScreenplay(dataDir: string, episodeId: string): Screenplay | null {
  const p = join(episodeDir(dataDir, episodeId), 'screenplay.json');
  if (!existsSync(p)) return null;
  return ScreenplaySchema.parse(JSON.parse(readFileSync(p, 'utf8')));
}

export function episodeEstimate(db: Db, env: Env, dataDir: string, id: string): Estimate | null {
  const ep = mustGet(db, id);
  const sp = readScreenplay(dataDir, id);
  if (!sp) return null;
  return estimate(sp, ep.qualityProfile, { mock: env.PROVIDER_MODE === 'mock' });
}

/** AWAITING_COST_CONFIRM -> GENERATING after the user acknowledged the estimate (PLAN section 11). */
export function confirmCost(db: Db, env: Env, dataDir: string, id: string, acknowledged: boolean): Episode {
  if (acknowledged !== true) throw new ActionError('not_acknowledged', 'Tick that you have read the estimate.');
  return db.tx(() => {
    const ep = mustGet(db, id);
    if (ep.status !== 'AWAITING_COST_CONFIRM') {
      throw new ActionError('illegal_state', `Confirmation is not possible in state ${ep.status}.`);
    }
    const est = episodeEstimate(db, env, dataDir, id);
    if (!est) throw new ActionError('illegal_state', 'There is no screenplay yet.');
    if (est.total.credits > env.MAX_CREDITS_PER_EPISODE) {
      throw new ActionError(
        'over_cap',
        `The estimate (${est.total.credits} credits) is over the cap of ${env.MAX_CREDITS_PER_EPISODE}.`,
      );
    }
    if (est.total.usdMicros > env.MAX_USD_PER_EPISODE * 1_000_000) {
      throw new ActionError('over_cap', `The USD estimate is over the cap of $${env.MAX_USD_PER_EPISODE}.`);
    }
    return applyEpisodeEvent(db, id, 'CONFIRM_COST', {
      costConfirmedAt: nowIso(),
      estCredits: est.total.credits,
      estUsdMicros: est.total.usdMicros,
    });
  });
}

/**
 * Owner correction 2026-12-12: the cost gate exists only while a provider that costs real money or credits is active.
 * Decided from the resolved providers (not the mode string): `claude-cli` uses the subscription plan and every `mock`
 * is free; `anthropic-api` (billed per token) or any real media/voice provider (Magnific credits, Gemini/ElevenLabs)
 * keeps the gate, so `hybrid` with LLM_PROVIDER=anthropic-api still waits for the admin.
 */
export function costGateRequired(env: Env): boolean {
  if (env.COST_CONFIRM === 'always') return true;
  return paidProvidersActive(env);
}

/** A provider that costs real money or credits is active (whatever COST_CONFIRM says). */
export function paidProvidersActive(env: Env): boolean {
  const p = env.providers;
  if (p.llm === 'anthropic-api' || p.qa === 'anthropic-api') return true;
  return [p.image, p.video, p.voice, p.lipsync, p.music, p.sfx].some((x) => x !== 'mock');
}

/** Why a film with a paid provider waits for the admin instead of auto-confirming (null = it may auto-confirm). */
export function autoConfirmBlock(db: Db, env: Env, estCredits: number, now = Date.now()): 'over_film_cap' | 'over_day_cap' | null {
  if (estCredits > env.MAX_CREDITS_PER_EPISODE) return 'over_film_cap';
  if (estCredits > env.MAX_CREDITS_PER_DAY - spentToday(db, now)) return 'over_day_cap';
  return null;
}

/**
 * AWAITING_COST_CONFIRM -> GENERATING without a person when no paid provider is active (the estimate is recorded as
 * with a manual confirmation and an admin-only `cost.updated {autoConfirmed: true}` event is written). Returns null
 * when the gate applies or the estimate is over a cap (the film then waits for the admin until the timeout).
 */
export function autoConfirmCost(db: Db, env: Env, dataDir: string, id: string): Episode | null {
  if (env.COST_CONFIRM === 'always') return null;
  if (costGateRequired(env)) {
    // DECISIONS 2026-12-12: with the Magnific pipeline a film confirms itself when its estimate fits the film cap and
    // what is left of the day cap; otherwise the admin decides on the production page (or it times out).
    if (!usesMagnificMcp(env) || env.providers.llm === 'anthropic-api') return null;
    const est = episodeEstimate(db, env, dataDir, id);
    if (!est) return null;
    const block = autoConfirmBlock(db, env, est.total.credits);
    if (block) {
      const ep = getEpisode(db, id);
      if (ep && ep.pauseCode !== block) {
        db.tx(() => {
          updateEpisode(db, id, { pauseCode: block, pauseReason: `Waiting for the admin: the estimate (${est.total.credits} credits) does not fit ${block === 'over_film_cap' ? `the film cap of ${env.MAX_CREDITS_PER_EPISODE}` : `what is left of the daily cap of ${env.MAX_CREDITS_PER_DAY}`}.` });
          insertEvent(db, { episodeId: id, type: 'cost.updated', payload: { id, needsAdmin: true, reason: block, estCredits: est.total.credits } });
        });
      }
      return null;
    }
  }
  try {
    return db.tx(() => {
      const ep = confirmCost(db, env, dataDir, id, true);
      insertEvent(db, {
        episodeId: id,
        type: 'cost.updated',
        payload: { id, estCredits: ep.estCredits, estUsdMicros: ep.estUsdMicros, autoConfirmed: true },
      });
      return ep;
    });
  } catch (e) {
    if (e instanceof ActionError) return null;
    throw e;
  }
}

/**
 * A film waiting for the admin's cost approval longer than COST_CONFIRM_TIMEOUT_MIN fails with `cost_confirm_timeout`
 * and frees the slot. The wait is measured from `updated_at`, which the transition into AWAITING_COST_CONFIRM sets and
 * nothing changes while it waits, so it survives a restart. Paused episodes are left to the admin.
 */
export function expireCostWait(db: Db, env: Env, id: string, now = Date.now()): Episode | null {
  return db.tx(() => {
    const ep = getEpisode(db, id);
    if (!ep || ep.status !== 'AWAITING_COST_CONFIRM') return null;
    if (now - Date.parse(ep.updatedAt) < env.COST_CONFIRM_TIMEOUT_MIN * 60_000) return null;
    return applyEpisodeEvent(db, id, 'FAIL', {
      error: `Nobody approved the cost estimate within ${env.COST_CONFIRM_TIMEOUT_MIN} minutes.`,
      errorCode: 'cost_confirm_timeout',
    });
  });
}

/** The creating site session cancels its own film while it waits for the admin's cost approval (and only then). */
export function cancelWaitingEpisode(db: Db, id: string): Episode {
  return db.tx(() => {
    const ep = mustGet(db, id);
    if (ep.status !== 'AWAITING_COST_CONFIRM') {
      throw new ActionError('illegal_state', `Only a film waiting for approval can be cancelled here (state ${ep.status}).`);
    }
    return applyEpisodeEvent(db, id, 'CANCEL');
  });
}

const DELETABLE = new Set(['DRAFT', 'COMPLETED', 'FAILED', 'CANCELLED']);

/**
 * Removes the episode folder first, then the rows (cascade), so a failure never leaves files without a row that
 * could delete them later (PLAN-NEXT B10). Only when the episode is not active.
 */
export function deleteEpisode(db: Db, dataDir: string, id: string): void {
  const ep = mustGet(db, id);
  if (!DELETABLE.has(ep.status)) {
    throw new ActionError('illegal_state', 'Stop (cancel) the episode before deleting it.');
  }
  bookOutstanding(db, id); // the ledger outlives the rows (item 6)
  removeEpisodeDir(dataDir, id);
  if (!deleteEpisodeRows(db, id)) throw new NotFoundError('episode', id);
}
