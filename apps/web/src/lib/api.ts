/** Same-origin JSON API client. Mutations always send Content-Type: application/json (server requirement). */
import { rememberCancelToken } from './cancelWait';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Numbers some errors carry (creation limits: `limit`, `retryAfterSec`). */
    public readonly details: { limit?: number; retryAfterSec?: number } = {},
  ) {
    super(message);
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

export async function api<T = unknown>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string; limit?: number; retryAfterSec?: number } } | null)?.error;
    // Only a lost site session sends the user to /login; `admin_required` is handled by the admin page.
    if (res.status === 401 && err?.code === 'unauthorized' && path !== '/auth/login') onUnauthorized?.();
    throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `HTTP ${res.status}`, {
      limit: typeof err?.limit === 'number' ? err.limit : undefined,
      retryAfterSec: typeof err?.retryAfterSec === 'number' ? err.retryAfterSec : undefined,
    });
  }
  // A new film: keep its cancel token (cancel while waiting for approval, lib/cancelWait.ts).
  if (method === 'POST' && path === '/episodes') rememberCancelToken(data);
  return data as T;
}

// ---- types mirrored from the server responses ----

export type EpisodeStatus =
  | 'DRAFT'
  | 'QUEUED'
  | 'SCRIPTING'
  | 'AWAITING_COST_CONFIRM'
  | 'GENERATING'
  | 'COMPLETED'
  | 'PAUSED_USER'
  | 'PAUSED_RATE_LIMIT'
  | 'PAUSED_NEEDS_HUMAN'
  | 'PAUSED_BUDGET'
  | 'FAILED'
  | 'CANCELLED';

export type Episode = {
  id: string;
  title: string | null;
  prompt: string;
  genre: string;
  visualStyle: string;
  language: string;
  aspect: '16:9' | '9:16';
  targetSec: number;
  status: EpisodeStatus;
  resumeStatus: EpisodeStatus | null;
  pauseReason: string | null;
  pauseCode: string | null;
  queuePos: number | null;
  estCredits: number | null;
  estUsdMicros: number | null;
  costConfirmedAt: string | null;
  spentCredits: number;
  spentUsdMicros: number;
  playable: boolean;
  completedAt: string | null;
  error: string | null;
  errorCode: string | null;
  createdAt: string;
  qualityProfile: { profile: string; videoResolution: string; relax: boolean; providerMode: string };
};
/** `card`: URL of the episode's card picture (site session only); null/missing until a frame exists or on an older server. */
export type EpisodeListItem = Episode & { shotsTotal: number; shotsReady: number; shotsFailed: number; card?: string | null };

export type Chunk = { id: string; idx: number; act: string | null; status: string; durationMs: number | null };
export type ShotView = {
  id: string;
  /** 1-based order in the episode (chunk order, then shot order). */
  seq: number;
  chunkId: string;
  idx: number;
  kind: 'dialogue' | 'narration' | 'silent';
  status: string;
  plannedSec: number;
  finalSec: number | null;
  attempt: number;
  warning: string | null;
  error: string | null;
  sceneLocation: string;
  steps: { step: string; status: string; attempt: number }[];
};

export type EpisodeDetail = {
  episode: Episode;
  chunks: Chunk[];
  shots: ShotView[];
  /** What the published HLS playlist holds; expected = sum of final (or planned) shot lengths. */
  media: { availableMs: number; expectedMs: number; segments: number; ended: boolean; thresholdMs: number };
  stepsSummary: { total: number; done: number; running: number; failed: number };
  /** Calls finished out of calls planned while the screenplay is written (null outside scripting). */
  screenplayProgress: { done: number; total: number } | null;
  llm: LlmTotals;
  lastEventId: number;
};

/** GET /api/episodes/:id for a site session (the watch page): no shots, steps, screenplay or cost. */
export type EpisodeWatchDetail = {
  episode: Pick<Episode, 'id' | 'title' | 'prompt' | 'genre' | 'aspect' | 'targetSec' | 'status' | 'playable' | 'resumeStatus' | 'errorCode'> & { card?: string | null };
  media: EpisodeDetail['media'];
  /** Spoken lines and their times only (captions); missing on an older server. */
  captions?: { startMs: number; endMs: number; text: string }[];
  /** The first shot that is not ready, when it failed: the film stops there until it is retried. */
  blocked: { id: string; seq: number } | null;
  /** False while real (paid) generation is on: only the admin may retry a shot (REVIEW-PIPELINE item 2). */
  shotRetry?: boolean;
  lastEventId: number;
};

export type LlmTotals = { calls: number; inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number };

export type Option = { id: string };
export type AppConfig = {
  genres: Option[];
  visualStyles: Option[];
  durations: { value: number }[];
  languages: Option[];
  aspects: Option[];
  promptMin: number;
  promptMax: number;
  providerMode: string;
  qualityProfile: string;
  /** Removed from /api/config (2026-12-12: no cost numbers for visitors); older servers still send it. */
  caps?: { credits: number; usd: number };
  maxQueueSize: number;
  /** GENERATION_ENABLED (default true); only an explicit `false` means stopped. */
  generationEnabled?: boolean;
  /** Expected `claude -p` calls per length (e.g. {"60": 2, "600": 6}); null when no Claude is used (mock). */
  claudeCalls: Record<string, number> | null;
};

export type EstimateLine = { step: string; params: Record<string, string | number>; count: number; credits: number; usdMicros: number; freeInRelax: boolean };
export type EstimateResponse = {
  estimate: {
    lines: EstimateLine[];
    total: { credits: number; usdMicros: number };
    worstCase: { credits: number; usdMicros: number };
    assumptions: string[];
    mock: boolean;
  };
  caps: { credits: number; usdMicros: number };
  /** Daily cap (2026-12-12); absent on an older server. */
  day?: { cap: number; spent: number; remaining: number };
  /** Why a paid film waits for the admin instead of confirming itself. */
  waitReason?: 'over_film_cap' | 'over_day_cap' | null;
  overCap: boolean;
  confirmedAt: string | null;
  spent: { credits: number; usdMicros: number };
  llm: LlmTotals;
};

export type HealthCheck = { id: string; label: string; status: 'ok' | 'warn' | 'fail' | 'skipped'; detail: string };
export type AppEvent = { id: number; episodeId: string | null; shotId: string | null; type: string; payload: Record<string, unknown>; createdAt: string };

export function usd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(micros > 0 && micros < 10_000 ? 4 : 2)}`;
}

/** GET /api/create-quota: whether this session may start an episode now (creation limits, L1). */
export type CreateQuota = {
  /** GENERATION_ENABLED; only an explicit `false` means stopped (missing = an older server = open). */
  generationEnabled?: boolean;
  allowed: boolean;
  block: { code: string; limit: number; retryAfterSec: number } | null;
};

/** New films are open unless the server says `generationEnabled: false` (emergency stop; no standing UI notice). */
export function generationOpen(x: { generationEnabled?: boolean } | null | undefined): boolean {
  return x?.generationEnabled !== false;
}
