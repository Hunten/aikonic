import type { MessageKey } from './i18n/en';

/**
 * What the watch page says while an episode cannot be played yet (owner correction 2026-12-12). Only GENERATING (or
 * paused from it) talks about seconds ready; waiting for approval says so honestly instead of "Playback starts when…".
 */
export function waitingKey(status: string, resumeStatus: string | null = null): MessageKey {
  const s = status.startsWith('PAUSED_') && resumeStatus ? resumeStatus : status;
  switch (s) {
    case 'DRAFT':
    case 'QUEUED':
      return 'wait.queued';
    case 'SCRIPTING':
      return 'wait.scripting';
    case 'AWAITING_COST_CONFIRM':
      return 'wait.approval';
    case 'CANCELLED':
      return 'wait.cancelled';
    case 'FAILED':
      return 'wait.failed';
    default:
      return 'episode.notPlayable';
  }
}

/** The owner's browser may cancel only while the film waits for approval, and only with its token. */
export function canCancelWait(status: string, token: string | null): boolean {
  return status === 'AWAITING_COST_CONFIRM' && token !== null;
}
