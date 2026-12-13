import { describe, expect, it } from 'vitest';
import {
  ACTIVE_EPISODE_STATUSES,
  CHUNK_EVENTS,
  CHUNK_STATUSES,
  CHUNK_TRANSITIONS,
  EPISODE_EVENTS,
  EPISODE_STATUSES,
  EPISODE_TRANSITIONS,
  IllegalTransition,
  MAX_QA_ATTEMPT,
  PAUSED_EPISODE_STATUSES,
  SHOT_EVENTS,
  SHOT_KINDS,
  SHOT_PIPELINES,
  SHOT_STATUSES,
  STEP_EVENTS,
  STEP_STATUSES,
  STEP_TRANSITIONS,
  canEpisode,
  canStartChunk,
  chunkTransition,
  episodeTransition,
  isActiveEpisode,
  isPausedEpisode,
  shotTransition,
  shotTransitionTable,
  stepTransition,
  type EpisodeStatus,
  type ShotKind,
} from '../src/state';

describe('episode state machine', () => {
  const legal: [EpisodeStatus, (typeof EPISODE_EVENTS)[number], EpisodeStatus][] = [
    ['DRAFT', 'ENQUEUE', 'QUEUED'],
    ['DRAFT', 'CANCEL', 'CANCELLED'],
    ['QUEUED', 'START_SCRIPT', 'SCRIPTING'],
    ['SCRIPTING', 'SCRIPT_DONE', 'AWAITING_COST_CONFIRM'],
    ['AWAITING_COST_CONFIRM', 'CONFIRM_COST', 'GENERATING'],
    ['GENERATING', 'COMPLETE', 'COMPLETED'],
    ['FAILED', 'RETRY', 'QUEUED'],
    ['FAILED', 'CANCEL', 'CANCELLED'],
  ];
  for (const s of ACTIVE_EPISODE_STATUSES) {
    legal.push([s, 'PAUSE_USER', 'PAUSED_USER'], [s, 'PAUSE_RATE_LIMIT', 'PAUSED_RATE_LIMIT']);
    legal.push([s, 'PAUSE_NEEDS_HUMAN', 'PAUSED_NEEDS_HUMAN'], [s, 'PAUSE_BUDGET', 'PAUSED_BUDGET']);
    legal.push([s, 'FAIL', 'FAILED'], [s, 'CANCEL', 'CANCELLED']);
  }
  for (const s of PAUSED_EPISODE_STATUSES) legal.push([s, 'FAIL', 'FAILED'], [s, 'CANCEL', 'CANCELLED']);

  it.each(legal)('%s --%s--> %s', (from, ev, to) => {
    expect(episodeTransition({ status: from, resumeStatus: null }, ev).status).toBe(to);
  });

  it('the table has exactly these transitions plus RESUME from paused states', () => {
    let count = 0;
    for (const s of EPISODE_STATUSES) count += Object.keys(EPISODE_TRANSITIONS[s]).length;
    expect(count).toBe(legal.length + PAUSED_EPISODE_STATUSES.length);
  });

  it('every state rejects at least one event', () => {
    for (const s of EPISODE_STATUSES) {
      const illegal = EPISODE_EVENTS.find((e) => !canEpisode(s, e));
      expect(illegal, s).toBeDefined();
      expect(() => episodeTransition({ status: s, resumeStatus: 'GENERATING' }, illegal!)).toThrow(IllegalTransition);
    }
  });

  it('terminal states accept nothing; COMPLETED cannot be retried', () => {
    for (const ev of EPISODE_EVENTS) {
      expect(canEpisode('COMPLETED', ev)).toBe(false);
      expect(canEpisode('CANCELLED', ev)).toBe(false);
    }
  });

  it('pause stores resume_status and resume returns to it', () => {
    for (const s of ACTIVE_EPISODE_STATUSES) {
      for (const ev of ['PAUSE_USER', 'PAUSE_RATE_LIMIT', 'PAUSE_NEEDS_HUMAN', 'PAUSE_BUDGET'] as const) {
        const paused = episodeTransition({ status: s, resumeStatus: null }, ev);
        expect(isPausedEpisode(paused.status)).toBe(true);
        expect(paused.resumeStatus).toBe(s);
        const resumed = episodeTransition(paused, 'RESUME');
        expect(resumed).toEqual({ status: s, resumeStatus: null });
      }
    }
  });

  it('resume without a valid resume_status is illegal; paused cannot be paused again', () => {
    expect(() => episodeTransition({ status: 'PAUSED_USER', resumeStatus: null }, 'RESUME')).toThrow(IllegalTransition);
    expect(() => episodeTransition({ status: 'PAUSED_USER', resumeStatus: 'COMPLETED' }, 'RESUME')).toThrow(IllegalTransition);
    expect(() => episodeTransition({ status: 'PAUSED_USER', resumeStatus: 'GENERATING' }, 'PAUSE_USER')).toThrow(IllegalTransition);
  });

  it('classifies statuses', () => {
    expect(isActiveEpisode('GENERATING')).toBe(true);
    expect(isActiveEpisode('COMPLETED')).toBe(false);
    expect(isPausedEpisode('PAUSED_BUDGET')).toBe(true);
  });
});

describe('chunk state machine', () => {
  const legal = [
    ['PENDING', 'START', 'GENERATING'],
    ['GENERATING', 'ASSEMBLE', 'ASSEMBLING'],
    ['ASSEMBLING', 'READY', 'READY'],
    ['PENDING', 'FAIL', 'FAILED'],
    ['GENERATING', 'FAIL', 'FAILED'],
    ['ASSEMBLING', 'FAIL', 'FAILED'],
    ['FAILED', 'RETRY', 'PENDING'],
  ] as const;
  it.each(legal)('%s --%s--> %s', (from, ev, to) => expect(chunkTransition(from, ev)).toBe(to));
  it('table size matches', () => {
    expect(CHUNK_STATUSES.reduce((n, s) => n + Object.keys(CHUNK_TRANSITIONS[s]).length, 0)).toBe(legal.length);
  });
  it('every state rejects at least one event', () => {
    for (const s of CHUNK_STATUSES) {
      const bad = CHUNK_EVENTS.find((e) => CHUNK_TRANSITIONS[s][e] === undefined)!;
      expect(() => chunkTransition(s, bad)).toThrow(IllegalTransition);
    }
  });
  it('strict order: a chunk starts only after the previous one is READY', () => {
    expect(canStartChunk(null)).toBe(true);
    expect(canStartChunk('READY')).toBe(true);
    for (const s of ['PENDING', 'GENERATING', 'ASSEMBLING', 'FAILED'] as const) expect(canStartChunk(s)).toBe(false);
  });
});

describe('shot state machine', () => {
  function walk(kind: ShotKind): string[] {
    const seen: string[] = [];
    let st = { kind, status: 'PENDING' as (typeof SHOT_STATUSES)[number], attempt: 0 };
    seen.push(st.status);
    while (st.status !== 'READY') {
      st = shotTransition(st, 'ADVANCE');
      seen.push(st.status);
    }
    return seen;
  }

  it('dialogue walks every stage including LIPSYNC', () => {
    expect(walk('dialogue')).toEqual(['PENDING', 'VOICE', 'TIMING', 'IMAGES', 'VIDEO', 'LIPSYNC', 'QA', 'MIX', 'READY']);
  });
  it('narration never enters LIPSYNC', () => {
    const w = walk('narration');
    expect(w).not.toContain('LIPSYNC');
    expect(w).toContain('VOICE');
  });
  it('silent never enters VOICE or LIPSYNC', () => {
    const w = walk('silent');
    expect(w).not.toContain('VOICE');
    expect(w).not.toContain('LIPSYNC');
    expect(w).toEqual(['PENDING', 'TIMING', 'IMAGES', 'VIDEO', 'QA', 'MIX', 'READY']);
  });
  it('no kind can be forced into a stage outside its pipeline', () => {
    for (const kind of SHOT_KINDS) {
      const table = shotTransitionTable(kind);
      const reachable = new Set(table.map((r) => r.to));
      for (const s of SHOT_STATUSES) {
        if (s === 'FAILED' || s === 'PENDING') continue;
        expect(reachable.has(s), `${kind} -> ${s}`).toBe(SHOT_PIPELINES[kind].includes(s));
      }
    }
  });

  it('QA failure goes back to IMAGES with attempt+1 while attempts remain', () => {
    const r1 = shotTransition({ kind: 'dialogue', status: 'QA', attempt: 0 }, 'QA_FAIL');
    expect(r1).toEqual({ kind: 'dialogue', status: 'IMAGES', attempt: 1 });
    const r2 = shotTransition({ ...r1, status: 'QA' }, 'QA_FAIL');
    expect(r2.attempt).toBe(2);
  });
  it('QA failure at the last attempt does not loop: keeps the best take with a warning', () => {
    const r = shotTransition({ kind: 'narration', status: 'QA', attempt: MAX_QA_ATTEMPT }, 'QA_FAIL');
    expect(r.status).toBe('MIX');
    expect(r.attempt).toBe(MAX_QA_ATTEMPT);
    expect(r.warning).toBe('qa_max_retries');
  });
  it('QA_FAIL outside QA is illegal', () => {
    expect(() => shotTransition({ kind: 'silent', status: 'VIDEO', attempt: 0 }, 'QA_FAIL')).toThrow(IllegalTransition);
  });

  it('SPLIT only from TIMING for spoken shots', () => {
    expect(shotTransition({ kind: 'dialogue', status: 'TIMING', attempt: 0 }, 'SPLIT').split).toBe(true);
    expect(shotTransition({ kind: 'narration', status: 'TIMING', attempt: 0 }, 'SPLIT').split).toBe(true);
    expect(() => shotTransition({ kind: 'silent', status: 'TIMING', attempt: 0 }, 'SPLIT')).toThrow(IllegalTransition);
    expect(() => shotTransition({ kind: 'dialogue', status: 'VOICE', attempt: 0 }, 'SPLIT')).toThrow(IllegalTransition);
  });

  it('any non-final stage can FAIL; FAILED -> PENDING on RETRY', () => {
    for (const kind of SHOT_KINDS) {
      for (const s of SHOT_PIPELINES[kind]) {
        if (s === 'READY') {
          expect(() => shotTransition({ kind, status: s, attempt: 0 }, 'FAIL')).toThrow(IllegalTransition);
          continue;
        }
        expect(shotTransition({ kind, status: s, attempt: 0 }, 'FAIL').status).toBe('FAILED');
      }
      expect(shotTransition({ kind, status: 'FAILED', attempt: 1 }, 'RETRY')).toEqual({ kind, status: 'PENDING', attempt: 1 });
      expect(() => shotTransition({ kind, status: 'FAILED', attempt: 0 }, 'FAIL')).toThrow(IllegalTransition);
      expect(() => shotTransition({ kind, status: 'FAILED', attempt: 0 }, 'ADVANCE')).toThrow(IllegalTransition);
      expect(() => shotTransition({ kind, status: 'READY', attempt: 0 }, 'ADVANCE')).toThrow(IllegalTransition);
      expect(() => shotTransition({ kind, status: 'PENDING', attempt: 0 }, 'RETRY')).toThrow(IllegalTransition);
    }
  });

  it('every status rejects at least one event for every kind', () => {
    for (const kind of SHOT_KINDS) {
      for (const s of SHOT_STATUSES) {
        const rejected = SHOT_EVENTS.some((e) => {
          try {
            shotTransition({ kind, status: s, attempt: 0 }, e);
            return false;
          } catch (err) {
            return err instanceof IllegalTransition;
          }
        });
        expect(rejected, `${kind}/${s}`).toBe(true);
      }
    }
  });
});

describe('step state machine', () => {
  const legal = [
    ['PENDING', 'SUBMIT', 'SUBMITTED'],
    ['PENDING', 'START', 'RUNNING'],
    ['PENDING', 'FAIL', 'FAILED'],
    ['PENDING', 'SKIP', 'SKIPPED'],
    ['SUBMITTED', 'START', 'RUNNING'],
    ['SUBMITTED', 'DONE', 'DONE'],
    ['SUBMITTED', 'FAIL', 'FAILED'],
    ['RUNNING', 'DONE', 'DONE'],
    ['RUNNING', 'FAIL', 'FAILED'],
    ['RUNNING', 'RESET', 'PENDING'],
    ['FAILED', 'RETRY', 'PENDING'],
    // Phase 3: a DONE local media step whose output file is missing runs again.
    ['DONE', 'REDO', 'PENDING'],
  ] as const;
  it.each(legal)('%s --%s--> %s', (from, ev, to) => expect(stepTransition(from, ev)).toBe(to));
  it('table size matches', () => {
    expect(STEP_STATUSES.reduce((n, s) => n + Object.keys(STEP_TRANSITIONS[s]).length, 0)).toBe(legal.length);
  });
  it('every state rejects at least one event; DONE only allows REDO', () => {
    for (const s of STEP_STATUSES) {
      const bad = STEP_EVENTS.find((e) => STEP_TRANSITIONS[s][e] === undefined)!;
      expect(() => stepTransition(s, bad)).toThrow(IllegalTransition);
    }
    for (const e of STEP_EVENTS) if (e !== 'REDO') expect(() => stepTransition('DONE', e)).toThrow(IllegalTransition);
  });
});
