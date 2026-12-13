import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ASPECTS, DURATIONS, GENRES, LANGUAGES, PROMPT_MAX, PROMPT_MIN, VISUAL_STYLES } from '@serial/core/catalog';
import type { Db } from '@serial/core/db/client';
import { listChunks } from '@serial/core/db/repos/chunks';
import { getEpisode, listEpisodes } from '@serial/core/db/repos/episodes';
import { episodeEventsAfter, eventsAfter, lastEventId, toSiteEvent } from '@serial/core/db/repos/events';
import { llmTotals } from '@serial/core/db/repos/llmCalls';
import { listShotsOrdered } from '@serial/core/db/repos/shots';
import { isDroppedShot } from '@serial/core/state/shot';
import { playThresholdMs, readPlaylistState } from '@serial/core/media/hls';
import { cardSource, cardSources, cardUrl } from '@serial/core/media/card';
import { captionCues } from '@serial/core/media/segments';
import { listStepsByEpisode } from '@serial/core/db/repos/steps';
import type { Env } from '@serial/core/env';
import {
  ActionError,
  autoConfirmBlock,
  cancelEpisode,
  cancelWaitingEpisode,
  creationLimitsFromEnv,
  confirmCost,
  createFromBrief,
  deleteEpisode,
  episodeEstimate,
  paidProvidersActive,
  pauseEpisode,
  readScreenplay,
  resumeEpisode,
  retryEpisode,
  retryShot,
} from '@serial/core/runner/actions';
import type { Runner } from '@serial/core/runner/runner';
import { episodeDir } from '@serial/core/runner/files';
import { readScreenplayMeta, screenplayProgress } from '@serial/core/screenplay/engine';
import { spentToday } from '@serial/core/db/repos/creditSpend';
import { creationBlock, creationCounts } from '@serial/core/db/repos/creations';
import { sessionKey, siteSessionValue } from '../auth';
import { HttpError } from '../errors';
import { lastEventIdOf, openSse, type SseHub } from '../sse';

const Uuid = z.string().uuid();

/** Event types only the admin stream carries (site streams, incl. the per-episode one, never do). */
export const ADMIN_ONLY_EVENTS = new Set(['log', 'health.changed', 'cost.updated', 'step.status']);

/**
 * Episode fields a site session may read (owner requirement 2026-12-12, item 4: production data is admin-only). Cost
 * estimate and spend, the English error/pause details and the quality profile stay on the admin routes.
 */
const SITE_EPISODE_KEYS = [
  'id', 'title', 'prompt', 'genre', 'visualStyle', 'language', 'aspect', 'targetSec', 'status', 'resumeStatus', 'pauseCode',
  'queuePos', 'playable', 'completedAt', 'errorCode', 'createdAt', 'shotsTotal', 'shotsReady', 'shotsFailed',
] as const;
export function siteEpisode<E extends object>(e: E): Partial<E> {
  const out: Record<string, unknown> = {};
  for (const k of SITE_EPISODE_KEYS) if (k in e) out[k] = (e as Record<string, unknown>)[k];
  return out as Partial<E>;
}

/** Path prefix of the production routes (screenplay, shots, steps, estimate, controls): admin session only. */
const ADMIN_EP = '/api/admin/episodes';

function idParam(params: unknown): string {
  const id = (params as { id?: string }).id;
  const r = Uuid.safeParse(id);
  if (!r.success) throw new HttpError(404, 'not_found', 'Not found.');
  return r.data;
}

/**
 * Cancel token for the creating session (owner correction 2026-12-12): HMAC of the episode id and the session key, sent
 * once in the POST answer. Only a request from the same site session with that token may cancel the film, and only
 * while it waits for the cost approval. Nothing is stored: no schema change.
 */
export function cancelToken(secret: string, episodeId: string, sessKey: string): string {
  return createHmac('sha256', secret).update(`cancel-wait:${episodeId}:${sessKey}`, 'utf8').digest('hex').slice(0, 40);
}

const ids = <T extends readonly { id: string }[]>(xs: T) => xs.map((x) => x.id) as [string, ...string[]];

export const BriefSchema = z.object({
  prompt: z
    .string()
    .trim()
    .min(PROMPT_MIN, `The idea needs at least ${PROMPT_MIN} characters.`)
    .max(PROMPT_MAX, `The idea can have at most ${PROMPT_MAX} characters.`),
  genre: z.enum(ids(GENRES)),
  visualStyle: z.enum(ids(VISUAL_STYLES)),
  targetSec: z.literal(60),
  language: z.enum(ids(LANGUAGES)),
  aspect: z.enum(['16:9', '9:16']),
});

export function registerEpisodeRoutes(
  app: FastifyInstance,
  deps: { env: Env; db: Db; runner: Runner; dataDir: string; hub: SseHub; heartbeatMs?: number },
): void {
  const { env, db, runner, dataDir, hub } = deps;
  const wake = () => runner.wake();

  app.get('/api/config', async () => ({
    genres: GENRES,
    visualStyles: VISUAL_STYLES,
    durations: DURATIONS,
    languages: LANGUAGES,
    aspects: ASPECTS,
    promptMin: PROMPT_MIN,
    promptMax: PROMPT_MAX,
    providerMode: env.PROVIDER_MODE,
    providers: env.providers,
    qualityProfile: env.QUALITY_PROFILE,
    maxQueueSize: env.MAX_QUEUE_SIZE,
    generationEnabled: env.GENERATION_ENABLED,
    firstPlayThresholdSec: env.FIRST_PLAY_THRESHOLD_SEC,
    // Expected `claude -p` calls per screenplay without repairs (one trailer call); null when no Claude is used.
    claudeCalls: env.providers.llm === 'claude-cli' ? Object.fromEntries(DURATIONS.map((d) => [d.value, 1])) : null,
  }));

  const list = (full: boolean) => {
    const episodes = listEpisodes(db);
    const queue = episodes
      .filter((e) => e.status === 'QUEUED')
      .sort((a, b) => (a.queuePos ?? 0) - (b.queuePos ?? 0))
      .map((e) => e.id);
    // Card pictures for every episode in one query (owner requirement 2026-12-12); a URL only, the file is site-only.
    const cards = cardSources(db, dataDir, episodes.map((e) => e.id));
    const withCard = <T extends { id: string }>(e: T) => ({ ...e, card: cards.has(e.id) ? cardUrl(e.id, cards.get(e.id)!) : null });
    return {
      episodes: full ? episodes.map(withCard) : episodes.map((e) => withCard(siteEpisode(e) as typeof e)),
      queue,
      runnerPaused: runner.isPaused,
      lastEventId: lastEventId(db),
    };
  };
  app.get('/api/episodes', async () => list(false));
  app.get(ADMIN_EP, async () => list(true));

  app.post('/api/episodes', async (req, reply) => {
    // The generation switch comes first: nothing is parsed, counted, created or woken while it is off.
    // Also while the admin has the runner paused (owner requirement 2026-12-13): a request made then is refused, so
    // nothing piles up in the queue to be generated on resume.
    if (!env.GENERATION_ENABLED || runner.isPaused) throw new HttpError(503, 'generation_disabled', 'New films are not open yet.');
    const parsed = BriefSchema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'brief'}: ${i.message}`).join('; ');
      throw new HttpError(400, 'invalid_brief', msg);
    }
    const value = siteSessionValue(req, db);
    if (!value) throw new HttpError(401, 'unauthorized', 'Sign-in required.');
    const key = sessionKey(value);
    const ep = createFromBrief(db, env, parsed.data, { sessionId: key });
    wake();
    return reply.status(201).send({ episode: siteEpisode(ep), cancelToken: cancelToken(env.SESSION_SECRET, ep.id, key) });
  });

  /** Whether this session may start an episode now (home form and wizard show the limit before the POST). */
  app.get('/api/create-quota', async (req) => {
    const value = siteSessionValue(req, db);
    const sid = value ? sessionKey(value) : null;
    const limits = creationLimitsFromEnv(env);
    const block = creationBlock(db, sid, limits);
    return {
      generationEnabled: env.GENERATION_ENABLED,
      allowed: block === null && env.GENERATION_ENABLED,
      block: block ? { code: `create_limit_${block.scope}`, limit: block.limit, retryAfterSec: block.retryAfterSec } : null,
      used: creationCounts(db, sid),
      limits,
    };
  });

  /** What the watch page needs (site session): basics, media state and the shot that blocks playback, if any. */
  app.get('/api/episodes/:id', async (req) => {
    const id = idParam(req.params);
    const episode = getEpisode(db, id);
    if (!episode) throw new HttpError(404, 'not_found', 'Episode not found.');
    const ordered = listShotsOrdered(db, id);
    const first = ordered.find((s) => s.status !== 'READY');
    const playlist = readPlaylistState(episodeDir(dataDir, id));
    const card = cardSource(db, dataDir, id);
    return {
      episode: { ...siteEpisode(episode), card: card ? cardUrl(id, card) : null },
      // Captions (owner requirement 2026-12-12): ONLY the spoken words and their times, for the segments the playlist
      // already offers. Nothing else of the screenplay reaches a site session.
      captions: captionCues(db, id, playlist.segments),
      media: {
        ...playlist,
        expectedMs: ordered.reduce((t, s) => t + (isDroppedShot(s) ? 0 : (s.finalSec ?? s.plannedSec) * 1000), 0),
        thresholdMs: playThresholdMs(episode.targetSec, env.FIRST_PLAY_THRESHOLD_SEC),
      },
      blocked: first && first.status === 'FAILED' ? { id: first.id, seq: first.seq } : null,
      shotRetry: !paidProvidersActive(env),
      lastEventId: lastEventId(db),
    };
  });

  /** Production view (admin only): chunks, shots with steps, Claude usage. */
  app.get(`${ADMIN_EP}/:id`, async (req) => {
    const id = idParam(req.params);
    const episode = getEpisode(db, id);
    if (!episode) throw new HttpError(404, 'not_found', 'Episode not found.');
    const chunks = listChunks(db, id);
    const steps = listStepsByEpisode(db, id);
    const byShot = new Map<string, { step: string; status: string; attempt: number }[]>();
    for (const s of steps) {
      if (!s.shotId) continue;
      const list = byShot.get(s.shotId) ?? [];
      list.push({ step: s.step, status: s.status, attempt: s.attempt });
      byShot.set(s.shotId, list);
    }
    const ordered = listShotsOrdered(db, id);
    const shots = ordered.map((s) => ({
      id: s.id,
      seq: s.seq,
      chunkId: s.chunkId,
      idx: s.idx,
      kind: s.kind,
      status: s.status,
      plannedSec: s.plannedSec,
      finalSec: s.finalSec,
      attempt: s.attempt,
      warning: s.warning,
      error: s.error,
      sceneLocation: s.spec.sceneLocation,
      steps: byShot.get(s.id) ?? [],
    }));
    const stepsSummary = {
      total: steps.length,
      done: steps.filter((s) => s.status === 'DONE').length,
      running: steps.filter((s) => s.status === 'RUNNING' || s.status === 'SUBMITTED').length,
      failed: steps.filter((s) => s.status === 'FAILED').length,
    };
    const scripting = episode.status === 'SCRIPTING' || episode.resumeStatus === 'SCRIPTING';
    const media = {
      ...readPlaylistState(episodeDir(dataDir, id)),
      expectedMs: ordered.reduce((t, s) => t + (isDroppedShot(s) ? 0 : (s.finalSec ?? s.plannedSec) * 1000), 0),
      thresholdMs: playThresholdMs(episode.targetSec, env.FIRST_PLAY_THRESHOLD_SEC),
    };
    return {
      episode,
      chunks,
      shots,
      media,
      stepsSummary,
      screenplayProgress: scripting ? screenplayProgress(episodeDir(dataDir, id), episode.targetSec) : null,
      llm: llmTotals(db, id),
      lastEventId: lastEventId(db),
    };
  });

  app.get(`${ADMIN_EP}/:id/screenplay`, async (req) => {
    const id = idParam(req.params);
    if (!getEpisode(db, id)) throw new HttpError(404, 'not_found', 'Episode not found.');
    const sp = readScreenplay(dataDir, id);
    if (!sp) throw new HttpError(404, 'not_ready', 'The screenplay is not ready yet.');
    const meta = readScreenplayMeta(episodeDir(dataDir, id));
    return { screenplay: sp, warnings: meta.warnings, skeletonId: meta.skeletonId };
  });

  app.get(`${ADMIN_EP}/:id/estimate`, async (req) => {
    const id = idParam(req.params);
    const ep = getEpisode(db, id);
    if (!ep) throw new HttpError(404, 'not_found', 'Episode not found.');
    const est = episodeEstimate(db, env, dataDir, id);
    if (!est) throw new HttpError(404, 'not_ready', 'The estimate appears after the screenplay.');
    const caps = { credits: env.MAX_CREDITS_PER_EPISODE, usdMicros: Math.round(env.MAX_USD_PER_EPISODE * 1_000_000) };
    const today = spentToday(db);
    return {
      estimate: est,
      caps,
      // Daily cap (admin numbers only): credits charged today, the cap, what is left; why auto-confirm did not happen.
      day: { cap: env.MAX_CREDITS_PER_DAY, spent: today, remaining: Math.max(0, env.MAX_CREDITS_PER_DAY - today) },
      waitReason: ep.status === 'AWAITING_COST_CONFIRM' ? autoConfirmBlock(db, env, est.total.credits) : null,
      overCap: est.total.credits > caps.credits || est.total.usdMicros > caps.usdMicros,
      confirmedAt: ep.costConfirmedAt,
      spent: { credits: ep.spentCredits, usdMicros: ep.spentUsdMicros },
      llm: llmTotals(db, id),
    };
  });

  app.post(`${ADMIN_EP}/:id/confirm-cost`, async (req) => {
    const id = idParam(req.params);
    const body = z.object({ acknowledged: z.literal(true) }).safeParse(req.body);
    if (!body.success) throw new ActionError('not_acknowledged', 'Tick that you have read the estimate.');
    const episode = confirmCost(db, env, dataDir, id, true);
    wake();
    return { episode };
  });

  const simple = { pause: pauseEpisode, resume: resumeEpisode, cancel: cancelEpisode, retry: retryEpisode } as const;
  for (const [name, fn] of Object.entries(simple)) {
    app.post(`${ADMIN_EP}/:id/${name}`, async (req) => {
      const episode = fn(db, idParam(req.params));
      wake();
      return { episode };
    });
  }

  // The creating session cancels its own film while it waits for the admin's cost approval (token from the POST).
  app.post('/api/episodes/:id/cancel', async (req) => {
    const id = idParam(req.params);
    const value = siteSessionValue(req, db);
    if (!value) throw new HttpError(401, 'unauthorized', 'Sign-in required.');
    const body = z.object({ token: z.string().regex(/^[0-9a-f]{40}$/) }).safeParse(req.body);
    const expected = Buffer.from(cancelToken(env.SESSION_SECRET, id, sessionKey(value)), 'utf8');
    if (!body.success || !timingSafeEqual(Buffer.from(body.data.token, 'utf8'), expected)) {
      throw new HttpError(403, 'not_owner', 'Only the session that started this film can cancel it.');
    }
    const episode = cancelWaitingEpisode(db, id);
    wake();
    return { episode: siteEpisode(episode) };
  });

  // Shot retry: the production page offers it to the admin. Viewers may retry only while every provider is free
  // (mock/hybrid): with paid generation a visitor's click must never buy anything again (REVIEW-PIPELINE item 2), and
  // a failed shot no longer stops the film (item 1).
  for (const path of ['/api/shots/:id/retry', '/api/admin/shots/:id/retry']) {
    const admin = path.startsWith('/api/admin/');
    app.post(path, async (req) => {
      const id = idParam(req.params);
      if (!admin && paidProvidersActive(env)) throw new HttpError(403, 'admin_only', 'Only the admin can retry a shot.');
      const shot = retryShot(db, id);
      wake();
      return { shot: { id: shot.id, status: shot.status } };
    });
  }

  app.delete(`${ADMIN_EP}/:id`, async (req, reply) => {
    deleteEpisode(db, dataDir, idParam(req.params));
    return reply.status(204).send();
  });

  app.get('/api/episodes/:id/events', async (req, reply) => {
    const id = idParam(req.params);
    if (!getEpisode(db, id)) throw new HttpError(404, 'not_found', 'Episode not found.');
    openSse({
      req,
      reply,
      db,
      hub,
      afterId: lastEventIdOf(req),
      replay: (after) => episodeEventsAfter(db, id, after, 10_000),
      currentMaxId: () => lastEventId(db),
      filter: (row) => row.episode_id === id && !ADMIN_ONLY_EVENTS.has(row.type),
      project: toSiteEvent,
      heartbeatMs: deps.heartbeatMs,
    });
  });

  app.get('/api/events', async (req, reply) => {
    openSse({
      req,
      reply,
      db,
      hub,
      afterId: lastEventIdOf(req),
      replay: (after) => eventsAfter(db, after, 1000),
      currentMaxId: () => lastEventId(db),
      // The site stream no longer carries admin-only events; /api/admin/events carries everything.
      filter: (row) => !ADMIN_ONLY_EVENTS.has(row.type),
      project: toSiteEvent,
      heartbeatMs: deps.heartbeatMs,
    });
  });
}
