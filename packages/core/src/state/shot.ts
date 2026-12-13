import { IllegalTransition } from './errors';

export const SHOT_KINDS = ['dialogue', 'narration', 'silent'] as const;
export type ShotKind = (typeof SHOT_KINDS)[number];

export const SHOT_STATUSES = [
  'PENDING',
  'VOICE',
  'TIMING',
  'IMAGES',
  'VIDEO',
  'LIPSYNC',
  'QA',
  'MIX',
  'READY',
  'FAILED',
] as const;
export type ShotStatus = (typeof SHOT_STATUSES)[number];

/**
 * ADVANCE = the current stage finished; SPLIT = TIMING replaced the shot by children (terminal for the parent);
 * SUBSTITUTE = a shot that failed for good is given up so the film can end (REVIEW-PIPELINE item 1): READY with the
 * warning `fallback_still` (a free still-frame substitute was mixed) or `fallback_dropped` (left out of the film).
 */
export const SHOT_EVENTS = ['ADVANCE', 'QA_FAIL', 'SPLIT', 'FAIL', 'RETRY', 'SUBSTITUTE'] as const;

/** Warnings of a substituted shot (shot.warning). */
export const SHOT_FALLBACK_WARNINGS = ['fallback_still', 'fallback_dropped'] as const;
export type ShotFallbackWarning = (typeof SHOT_FALLBACK_WARNINGS)[number];

/** A READY shot that is not in the film (substituted by nothing): no segment, no duration. */
export const isDroppedShot = (s: { status: ShotStatus; warning: string | null }) => s.status === 'READY' && s.warning === 'fallback_dropped';
export type ShotEvent = (typeof SHOT_EVENTS)[number];

/** Maximum QA re-generations (attempt counts from 0). */
export const MAX_QA_ATTEMPT = 2;

/** Ordered stages per shot kind (PLAN section 4). */
export const SHOT_PIPELINES: Record<ShotKind, readonly ShotStatus[]> = {
  dialogue: ['PENDING', 'VOICE', 'TIMING', 'IMAGES', 'VIDEO', 'LIPSYNC', 'QA', 'MIX', 'READY'],
  narration: ['PENDING', 'VOICE', 'TIMING', 'IMAGES', 'VIDEO', 'QA', 'MIX', 'READY'],
  silent: ['PENDING', 'TIMING', 'IMAGES', 'VIDEO', 'QA', 'MIX', 'READY'],
};

export type ShotState = { kind: ShotKind; status: ShotStatus; attempt: number };
export type ShotTransitionResult = ShotState & {
  /** Set when QA failed on the last attempt and the best take is kept anyway. */
  warning?: 'qa_max_retries';
  /** Set on SPLIT: the parent row is replaced by children. */
  split?: true;
};

export function shotTransition(current: ShotState, event: ShotEvent): ShotTransitionResult {
  const { kind, status, attempt } = current;
  const pipeline = SHOT_PIPELINES[kind];
  const illegal = () => new IllegalTransition(`shot(${kind})`, status, event);
  switch (event) {
    case 'ADVANCE': {
      const i = pipeline.indexOf(status);
      const next = i >= 0 ? pipeline[i + 1] : undefined;
      if (next === undefined) throw illegal();
      return { kind, status: next, attempt };
    }
    case 'QA_FAIL': {
      if (status !== 'QA') throw illegal();
      if (attempt < MAX_QA_ATTEMPT) return { kind, status: 'IMAGES', attempt: attempt + 1 };
      // Out of retries: keep the best take and mix it with a warning (never loops).
      return { kind, status: 'MIX', attempt, warning: 'qa_max_retries' };
    }
    case 'SPLIT': {
      if (status !== 'TIMING' || kind === 'silent') throw illegal();
      return { kind, status, attempt, split: true };
    }
    case 'FAIL': {
      if (status === 'READY' || status === 'FAILED') throw illegal();
      return { kind, status: 'FAILED', attempt };
    }
    case 'RETRY': {
      if (status !== 'FAILED') throw illegal();
      return { kind, status: 'PENDING', attempt };
    }
    case 'SUBSTITUTE': {
      if (status !== 'FAILED') throw illegal();
      return { kind, status: 'READY', attempt };
    }
  }
}

/** Every legal (from, event, to) triple for a kind; used by tests and documentation. */
export function shotTransitionTable(kind: ShotKind): { from: ShotStatus; event: ShotEvent; to: ShotStatus }[] {
  const rows: { from: ShotStatus; event: ShotEvent; to: ShotStatus }[] = [];
  for (const from of SHOT_STATUSES) {
    for (const event of SHOT_EVENTS) {
      for (const attempt of [0, MAX_QA_ATTEMPT]) {
        try {
          const r = shotTransition({ kind, status: from, attempt }, event);
          if (!rows.some((x) => x.from === from && x.event === event && x.to === r.status)) {
            rows.push({ from, event, to: r.status });
          }
        } catch {
          // illegal
        }
      }
    }
  }
  return rows;
}
