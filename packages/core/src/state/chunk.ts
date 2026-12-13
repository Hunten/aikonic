import { IllegalTransition } from './errors';

export const CHUNK_STATUSES = ['PENDING', 'GENERATING', 'ASSEMBLING', 'READY', 'FAILED'] as const;
export type ChunkStatus = (typeof CHUNK_STATUSES)[number];

export const CHUNK_EVENTS = ['START', 'ASSEMBLE', 'READY', 'FAIL', 'RETRY'] as const;
export type ChunkEvent = (typeof CHUNK_EVENTS)[number];

export const CHUNK_TRANSITIONS: Record<ChunkStatus, Partial<Record<ChunkEvent, ChunkStatus>>> = {
  PENDING: { START: 'GENERATING', FAIL: 'FAILED' },
  GENERATING: { ASSEMBLE: 'ASSEMBLING', FAIL: 'FAILED' },
  ASSEMBLING: { READY: 'READY', FAIL: 'FAILED' },
  READY: {},
  FAILED: { RETRY: 'PENDING' },
};

export function chunkTransition(current: ChunkStatus, event: ChunkEvent): ChunkStatus {
  const next = CHUNK_TRANSITIONS[current][event];
  if (next === undefined) throw new IllegalTransition('chunk', current, event);
  return next;
}

/** Strict priority: chunk n+1 may leave PENDING only when chunk n is READY. */
export function canStartChunk(previous: ChunkStatus | null): boolean {
  return previous === null || previous === 'READY';
}
