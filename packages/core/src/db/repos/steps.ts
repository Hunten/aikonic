import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { STEP_NAMES, STEP_STATUSES, stepTransition, type StepEvent, type StepName, type StepStatus } from '../../state/step';
import { nowIso, type Db, type Params } from '../client';
import { NotFoundError } from './episodes';
import { insertEvent } from './events';

export type StepRow = {
  id: string;
  episode_id: string;
  shot_id: string | null;
  step: string;
  subject: string;
  attempt: number;
  status: string;
  provider: string | null;
  remote_ref: string | null;
  input_hash: string;
  output_path: string | null;
  output_meta: string | null;
  est_credits: number;
  est_usd_micros: number;
  credits: number;
  usd_micros: number;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
};

export type Step = {
  id: string;
  episodeId: string;
  shotId: string | null;
  step: StepName;
  subject: string;
  attempt: number;
  status: StepStatus;
  provider: string | null;
  remoteRef: string | null;
  inputHash: string;
  outputPath: string | null;
  outputMeta: Record<string, unknown> | null;
  estCredits: number;
  estUsdMicros: number;
  credits: number;
  usdMicros: number;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};

const NameSchema = z.enum(STEP_NAMES);
const StatusSchema = z.enum(STEP_STATUSES);
const MetaSchema = z.record(z.string(), z.unknown());

export function mapStep(r: StepRow): Step {
  return {
    id: r.id,
    episodeId: r.episode_id,
    shotId: r.shot_id,
    step: NameSchema.parse(r.step),
    subject: r.subject,
    attempt: r.attempt,
    status: StatusSchema.parse(r.status),
    provider: r.provider,
    remoteRef: r.remote_ref,
    inputHash: r.input_hash,
    outputPath: r.output_path,
    outputMeta: r.output_meta === null ? null : MetaSchema.parse(JSON.parse(r.output_meta)),
    estCredits: r.est_credits,
    estUsdMicros: r.est_usd_micros,
    credits: r.credits,
    usdMicros: r.usd_micros,
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export type StepKey = { episodeId: string; shotId: string | null; step: StepName; subject?: string; attempt: number };

export function findStep(db: Db, k: StepKey): Step | undefined {
  const r = db.get<StepRow>(
    `SELECT * FROM steps WHERE episode_id = ? AND COALESCE(shot_id,'') = ? AND step = ? AND subject = ? AND attempt = ?`,
    k.episodeId,
    k.shotId ?? '',
    k.step,
    k.subject ?? '',
    k.attempt,
  );
  return r ? mapStep(r) : undefined;
}

export function createStep(
  db: Db,
  k: StepKey & { inputHash: string; provider?: string | null; estCredits?: number; estUsdMicros?: number },
): Step {
  const id = randomUUID();
  db.tx(() => {
    db.run(
      `INSERT INTO steps (id, episode_id, shot_id, step, subject, attempt, status, provider, input_hash, est_credits,
         est_usd_micros)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`,
      id,
      k.episodeId,
      k.shotId,
      k.step,
      k.subject ?? '',
      k.attempt,
      k.provider ?? null,
      k.inputHash,
      k.estCredits ?? 0,
      k.estUsdMicros ?? 0,
    );
    insertEvent(db, {
      episodeId: k.episodeId,
      shotId: k.shotId,
      type: 'step.status',
      payload: { id, step: k.step, subject: k.subject ?? '', attempt: k.attempt, from: null, to: 'PENDING' },
    });
  });
  return getStep(db, id)!;
}

export function getStep(db: Db, id: string): Step | undefined {
  const r = db.get<StepRow>('SELECT * FROM steps WHERE id = ?', id);
  return r ? mapStep(r) : undefined;
}

export function listStepsByEpisode(db: Db, episodeId: string): Step[] {
  return db
    .all<StepRow>('SELECT * FROM steps WHERE episode_id = ? ORDER BY started_at, step', episodeId)
    .map(mapStep);
}

/** Open steps (PENDING / SUBMITTED / RUNNING) across all episodes; uses steps_open. */
export function listOpenSteps(db: Db): Step[] {
  return db
    .all<StepRow>("SELECT * FROM steps WHERE status IN ('PENDING','SUBMITTED','RUNNING')")
    .map(mapStep);
}

/** Estimated cost of the episode's steps that are in flight (SUBMITTED/RUNNING): committed but not yet billed. */
export function inFlightEstimate(db: Db, episodeId: string): { credits: number; usdMicros: number } {
  const r = db.get<{ c: number | null; u: number | null }>(
    // A running remote step may already have charged part of its estimate (moved into the spend): count only the rest.
    "SELECT SUM(MAX(est_credits - credits, 0)) AS c, SUM(MAX(est_usd_micros - usd_micros, 0)) AS u FROM steps WHERE episode_id = ? AND status IN ('SUBMITTED','RUNNING')",
    episodeId,
  );
  return { credits: r?.c ?? 0, usdMicros: r?.u ?? 0 };
}

export function countSteps(db: Db, episodeId: string): number {
  return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM steps WHERE episode_id = ?', episodeId)?.n ?? 0;
}

export type StepPatch = {
  remoteRef?: string | null;
  provider?: string | null;
  inputHash?: string;
  outputPath?: string | null;
  outputMeta?: Record<string, unknown> | null;
  credits?: number;
  usdMicros?: number;
  error?: string | null;
};

export function applyStepEvent(db: Db, id: string, event: StepEvent, patch: StepPatch = {}): Step {
  return db.tx(() => {
    const cur = getStep(db, id);
    if (!cur) throw new NotFoundError('step', id);
    const next = stepTransition(cur.status, event);
    const sets: string[] = ['status = ?'];
    const params: Params = [next];
    const now = nowIso();
    if (next === 'RUNNING' || next === 'SUBMITTED') (sets.push('started_at = COALESCE(started_at, ?)'), params.push(now));
    if (next === 'DONE' || next === 'FAILED' || next === 'SKIPPED') (sets.push('finished_at = ?'), params.push(now));
    if (next === 'PENDING') sets.push('started_at = NULL', 'finished_at = NULL');
    const p: StepPatch = { ...patch };
    if (event === 'RETRY') p.error = null;
    if (p.remoteRef !== undefined) (sets.push('remote_ref = ?'), params.push(p.remoteRef));
    if (p.provider !== undefined) (sets.push('provider = ?'), params.push(p.provider));
    if (p.inputHash !== undefined) (sets.push('input_hash = ?'), params.push(p.inputHash));
    if (p.outputPath !== undefined) (sets.push('output_path = ?'), params.push(p.outputPath));
    if (p.outputMeta !== undefined) {
      sets.push('output_meta = ?');
      params.push(p.outputMeta === null ? null : JSON.stringify(p.outputMeta));
    }
    if (p.credits !== undefined) (sets.push('credits = ?'), params.push(p.credits));
    if (p.usdMicros !== undefined) (sets.push('usd_micros = ?'), params.push(p.usdMicros));
    if (p.error !== undefined) (sets.push('error = ?'), params.push(p.error));
    db.run(`UPDATE steps SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    insertEvent(db, {
      episodeId: cur.episodeId,
      shotId: cur.shotId,
      type: 'step.status',
      payload: {
        id,
        step: cur.step,
        subject: cur.subject,
        attempt: cur.attempt,
        from: cur.status,
        to: next,
        event,
        ...(p.error ? { error: p.error } : {}),
      },
    });
    return getStep(db, id)!;
  });
}

/** DONE steps of one kind for an episode (one query; e.g. every MIX output for the playlist). Uses steps_open. */
export function listDoneSteps(db: Db, episodeId: string, step: StepName): Step[] {
  return db
    .all<StepRow>("SELECT * FROM steps WHERE status = 'DONE' AND episode_id = ? AND step = ?", episodeId, step)
    .map(mapStep);
}

/** Estimated credits of every in-flight step of every episode (the per-day gate counts them as committed). */
export function inFlightCreditsAll(db: Db): number {
  const r = db.get<{ c: number | null }>("SELECT SUM(MAX(est_credits - credits, 0)) AS c FROM steps WHERE status IN ('SUBMITTED','RUNNING')");
  return r?.c ?? 0;
}

/** Steps of one shot (uses steps_shot): the remote ids of its DONE steps feed the next remote steps. */
export function listShotSteps(db: Db, shotId: string): Step[] {
  return db.all<StepRow>('SELECT * FROM steps WHERE shot_id = ?', shotId).map(mapStep);
}

/**
 * Checkpoint of a running remote step (CLAUDE.md: remote jobs store `remote_ref` before waiting). Not a status change:
 * it writes `remote_ref` and/or merges keys into `output_meta` at once, synchronously, so a restart finds them.
 * `remoteRef: null` clears the reference (the remote creation itself failed; the next run submits again).
 */
export function checkpointStep(db: Db, id: string, patch: { remoteRef?: string | null; meta?: Record<string, unknown> }): Step {
  return db.tx(() => {
    const cur = getStep(db, id);
    if (!cur) throw new NotFoundError('step', id);
    if (patch.remoteRef !== undefined) db.run('UPDATE steps SET remote_ref = ? WHERE id = ?', patch.remoteRef, id);
    if (patch.meta) db.run('UPDATE steps SET output_meta = ? WHERE id = ?', JSON.stringify({ ...(cur.outputMeta ?? {}), ...patch.meta }), id);
    return getStep(db, id)!;
  });
}

/** Adds charged credits to a step (remote providers report them as they happen). */
export function addStepCredits(db: Db, id: string, credits: number): void {
  db.run('UPDATE steps SET credits = credits + ? WHERE id = ?', Math.round(credits), id);
}

/**
 * Card pictures (owner requirement 2026-12-12): the DONE start frames of every episode in film order (chunk, shot,
 * newest attempt first), in ONE query for the whole list (no query per episode). Uses steps_open (status, episode_id).
 */
export function listStartFramesInFilmOrder(db: Db, episodeId?: string): { episodeId: string; stepId: string; outputPath: string }[] {
  const where = episodeId ? 'AND st.episode_id = ?' : '';
  return db
    .all<{ episode_id: string; id: string; output_path: string }>(
      `SELECT st.episode_id, st.id, st.output_path FROM steps st
         JOIN shots sh ON sh.id = st.shot_id JOIN chunks c ON c.id = sh.chunk_id
        WHERE st.status = 'DONE' AND st.step = 'START_FRAME' AND st.output_path IS NOT NULL ${where}
        ORDER BY st.episode_id, c.idx, sh.idx, st.attempt DESC`,
      ...(episodeId ? [episodeId] : []),
    )
    .map((r) => ({ episodeId: r.episode_id, stepId: r.id, outputPath: r.output_path }));
}
