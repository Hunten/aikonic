import { IllegalTransition } from './errors';

export const EPISODE_STATUSES = [
  'DRAFT',
  'QUEUED',
  'SCRIPTING',
  'AWAITING_COST_CONFIRM',
  'GENERATING',
  'COMPLETED',
  'PAUSED_USER',
  'PAUSED_RATE_LIMIT',
  'PAUSED_NEEDS_HUMAN',
  'PAUSED_BUDGET',
  'FAILED',
  'CANCELLED',
] as const;
export type EpisodeStatus = (typeof EPISODE_STATUSES)[number];

export const EPISODE_EVENTS = [
  'ENQUEUE',
  'START_SCRIPT',
  'SCRIPT_DONE',
  'CONFIRM_COST',
  'COMPLETE',
  'PAUSE_USER',
  'PAUSE_RATE_LIMIT',
  'PAUSE_NEEDS_HUMAN',
  'PAUSE_BUDGET',
  'RESUME',
  'FAIL',
  'CANCEL',
  'RETRY',
] as const;
export type EpisodeEvent = (typeof EPISODE_EVENTS)[number];

/** States in which work is pending or running; these can be paused, failed or cancelled. */
export const ACTIVE_EPISODE_STATUSES = ['QUEUED', 'SCRIPTING', 'AWAITING_COST_CONFIRM', 'GENERATING'] as const;
export type ActiveEpisodeStatus = (typeof ACTIVE_EPISODE_STATUSES)[number];

export const PAUSED_EPISODE_STATUSES = [
  'PAUSED_USER',
  'PAUSED_RATE_LIMIT',
  'PAUSED_NEEDS_HUMAN',
  'PAUSED_BUDGET',
] as const;
export type PausedEpisodeStatus = (typeof PAUSED_EPISODE_STATUSES)[number];

export const TERMINAL_EPISODE_STATUSES = ['COMPLETED', 'CANCELLED'] as const;

export function isActiveEpisode(s: EpisodeStatus): s is ActiveEpisodeStatus {
  return (ACTIVE_EPISODE_STATUSES as readonly string[]).includes(s);
}
export function isPausedEpisode(s: EpisodeStatus): s is PausedEpisodeStatus {
  return (PAUSED_EPISODE_STATUSES as readonly string[]).includes(s);
}

const PAUSE_TARGET: Record<string, PausedEpisodeStatus> = {
  PAUSE_USER: 'PAUSED_USER',
  PAUSE_RATE_LIMIT: 'PAUSED_RATE_LIMIT',
  PAUSE_NEEDS_HUMAN: 'PAUSED_NEEDS_HUMAN',
  PAUSE_BUDGET: 'PAUSED_BUDGET',
};

/**
 * Transition table. `'@resume'` means "go back to the stored resume_status".
 * Pause events from an active state store that state as resume_status.
 */
export const EPISODE_TRANSITIONS: Record<EpisodeStatus, Partial<Record<EpisodeEvent, EpisodeStatus | '@resume'>>> =
  (() => {
    const t: Record<EpisodeStatus, Partial<Record<EpisodeEvent, EpisodeStatus | '@resume'>>> = {
      DRAFT: { ENQUEUE: 'QUEUED', CANCEL: 'CANCELLED' },
      QUEUED: { START_SCRIPT: 'SCRIPTING' },
      SCRIPTING: { SCRIPT_DONE: 'AWAITING_COST_CONFIRM' },
      AWAITING_COST_CONFIRM: { CONFIRM_COST: 'GENERATING' },
      GENERATING: { COMPLETE: 'COMPLETED' },
      COMPLETED: {},
      PAUSED_USER: {},
      PAUSED_RATE_LIMIT: {},
      PAUSED_NEEDS_HUMAN: {},
      PAUSED_BUDGET: {},
      FAILED: { RETRY: 'QUEUED', CANCEL: 'CANCELLED' },
      CANCELLED: {},
    };
    for (const s of ACTIVE_EPISODE_STATUSES) {
      for (const [ev, target] of Object.entries(PAUSE_TARGET)) t[s][ev as EpisodeEvent] = target;
      t[s].FAIL = 'FAILED';
      t[s].CANCEL = 'CANCELLED';
    }
    for (const s of PAUSED_EPISODE_STATUSES) {
      t[s].RESUME = '@resume';
      t[s].FAIL = 'FAILED';
      t[s].CANCEL = 'CANCELLED';
    }
    return t;
  })();

export type EpisodeState = { status: EpisodeStatus; resumeStatus: EpisodeStatus | null };

export function episodeTransition(current: EpisodeState, event: EpisodeEvent): EpisodeState {
  const target = EPISODE_TRANSITIONS[current.status][event];
  if (target === undefined) throw new IllegalTransition('episode', current.status, event);
  if (target === '@resume') {
    if (!current.resumeStatus || !isActiveEpisode(current.resumeStatus)) {
      throw new IllegalTransition('episode', current.status, event);
    }
    return { status: current.resumeStatus, resumeStatus: null };
  }
  if (isPausedEpisode(target)) return { status: target, resumeStatus: current.status };
  return { status: target, resumeStatus: null };
}

export function canEpisode(status: EpisodeStatus, event: EpisodeEvent): boolean {
  return EPISODE_TRANSITIONS[status][event] !== undefined;
}
