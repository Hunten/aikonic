import { IllegalTransition } from './errors';

export const STEP_NAMES = [
  'SCREENPLAY',
  'REF_IMAGE',
  'VOICE',
  'START_FRAME',
  'END_FRAME',
  'VIDEO',
  'LIPSYNC',
  'QA',
  'MIX',
  /** Sound effects / ambience of a shot (Magnific MCP pipeline only; runs next to VIDEO). */
  'SFX',
] as const;
export type StepName = (typeof STEP_NAMES)[number];

export const STEP_STATUSES = ['PENDING', 'SUBMITTED', 'RUNNING', 'DONE', 'FAILED', 'SKIPPED'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/**
 * SUBMIT = remote job created and remote_ref stored; START = running (local or polled);
 * RESET = boot recovery of a RUNNING step that has no remote_ref; RETRY = failed step re-armed;
 * REDO = a DONE step whose output file is missing runs again (local media steps only; PLAN-PHASE3 C1).
 */
export const STEP_EVENTS = ['SUBMIT', 'START', 'DONE', 'FAIL', 'SKIP', 'RESET', 'RETRY', 'REDO'] as const;
export type StepEvent = (typeof STEP_EVENTS)[number];

export const STEP_TRANSITIONS: Record<StepStatus, Partial<Record<StepEvent, StepStatus>>> = {
  PENDING: { SUBMIT: 'SUBMITTED', START: 'RUNNING', FAIL: 'FAILED', SKIP: 'SKIPPED' },
  SUBMITTED: { START: 'RUNNING', DONE: 'DONE', FAIL: 'FAILED' },
  RUNNING: { DONE: 'DONE', FAIL: 'FAILED', RESET: 'PENDING' },
  DONE: { REDO: 'PENDING' },
  FAILED: { RETRY: 'PENDING' },
  SKIPPED: {},
};

export function stepTransition(current: StepStatus, event: StepEvent): StepStatus {
  const next = STEP_TRANSITIONS[current][event];
  if (next === undefined) throw new IllegalTransition('step', current, event);
  return next;
}
