import type { EpisodeStatus } from './api';
import type { T } from './i18n';

/** Status labels come from the dictionaries (`status.*`, `shot.*`, `chunk.*`, `kind.*`); never colour alone. */
export const episodeStatusLabel = (t: T, s: EpisodeStatus) => t.dyn(`status.${s}`, s);
export const shotStatusLabel = (t: T, s: string) => t.dyn(`shot.${s}`, s);
export const chunkStatusLabel = (t: T, s: string) => t.dyn(`chunk.${s}`, s);
export const kindLabel = (t: T, k: string) => t.dyn(`kind.${k}`, k);

export type Tone = 'ok' | 'warn' | 'bad' | 'neutral' | 'active';

export function episodeTone(s: EpisodeStatus): Tone {
  if (s === 'COMPLETED') return 'ok';
  if (s === 'FAILED') return 'bad';
  if (s.startsWith('PAUSED_') || s === 'AWAITING_COST_CONFIRM') return 'warn';
  if (s === 'SCRIPTING' || s === 'GENERATING') return 'active';
  return 'neutral';
}

export function shotTone(s: string): Tone {
  if (s === 'READY') return 'ok';
  if (s === 'FAILED') return 'bad';
  if (s === 'PENDING') return 'neutral';
  return 'active';
}
