import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ShotSpecSchema, type ShotSpec } from '../../screenplay/schema';
import { SHOT_KINDS, SHOT_STATUSES, shotTransition, type ShotEvent, type ShotKind, type ShotStatus } from '../../state/shot';
import { nowIso, type Db, type Params } from '../client';
import { NotFoundError } from './episodes';
import { insertEvent } from './events';

export type ShotRow = {
  id: string;
  episode_id: string;
  chunk_id: string;
  idx: number;
  kind: string;
  status: string;
  spec: string;
  planned_sec: number;
  final_sec: number | null;
  parent_shot_id: string | null;
  attempt: number;
  qa_score: number | null;
  warning: string | null;
  error: string | null;
  updated_at: string;
};

export type Shot = {
  id: string;
  episodeId: string;
  chunkId: string;
  idx: number;
  kind: ShotKind;
  status: ShotStatus;
  spec: ShotSpec;
  plannedSec: number;
  finalSec: number | null;
  parentShotId: string | null;
  attempt: number;
  qaScore: number | null;
  warning: string | null;
  error: string | null;
  updatedAt: string;
};

const KindSchema = z.enum(SHOT_KINDS);
const StatusSchema = z.enum(SHOT_STATUSES);

export function mapShot(r: ShotRow): Shot {
  return {
    id: r.id,
    episodeId: r.episode_id,
    chunkId: r.chunk_id,
    idx: r.idx,
    kind: KindSchema.parse(r.kind),
    status: StatusSchema.parse(r.status),
    spec: ShotSpecSchema.parse(JSON.parse(r.spec)),
    plannedSec: r.planned_sec,
    finalSec: r.final_sec,
    parentShotId: r.parent_shot_id,
    attempt: r.attempt,
    qaScore: r.qa_score,
    warning: r.warning,
    error: r.error,
    updatedAt: r.updated_at,
  };
}

export function createShot(
  db: Db,
  s: { episodeId: string; chunkId: string; idx: number; spec: ShotSpec; parentShotId?: string | null },
): Shot {
  const id = randomUUID();
  const now = nowIso();
  db.run(
    `INSERT INTO shots (id, episode_id, chunk_id, idx, kind, status, spec, planned_sec, parent_shot_id, updated_at)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`,
    id,
    s.episodeId,
    s.chunkId,
    s.idx,
    s.spec.kind,
    JSON.stringify(s.spec),
    s.spec.durationSec,
    s.parentShotId ?? null,
    now,
  );
  return getShot(db, id)!;
}

export function getShot(db: Db, id: string): Shot | undefined {
  const r = db.get<ShotRow>('SELECT * FROM shots WHERE id = ?', id);
  return r ? mapShot(r) : undefined;
}

/** Shots of an episode (uses index shots_episode). */
export const SHOTS_BY_EPISODE_SQL = 'SELECT * FROM shots WHERE episode_id = ? ORDER BY chunk_id, idx';

export function listShotsByEpisode(db: Db, episodeId: string): Shot[] {
  return db.all<ShotRow>(SHOTS_BY_EPISODE_SQL, episodeId).map(mapShot);
}

export function listShotsByChunk(db: Db, chunkId: string): Shot[] {
  return db.all<ShotRow>('SELECT * FROM shots WHERE chunk_id = ? ORDER BY idx', chunkId).map(mapShot);
}

export type ShotPatch = {
  finalSec?: number | null;
  qaScore?: number | null;
  warning?: string | null;
  error?: string | null;
};

export function applyShotEvent(db: Db, id: string, event: ShotEvent, patch: ShotPatch = {}): Shot {
  return db.tx(() => {
    const cur = getShot(db, id);
    if (!cur) throw new NotFoundError('shot', id);
    const next = shotTransition({ kind: cur.kind, status: cur.status, attempt: cur.attempt }, event);
    const sets: string[] = ['status = ?', 'attempt = ?', 'updated_at = ?'];
    const params: Params = [next.status, next.attempt, nowIso()];
    const p: ShotPatch = { ...patch };
    if (next.warning) p.warning = next.warning;
    if (event === 'RETRY') p.error = null;
    if (p.finalSec !== undefined) (sets.push('final_sec = ?'), params.push(p.finalSec));
    if (p.qaScore !== undefined) (sets.push('qa_score = ?'), params.push(p.qaScore));
    if (p.warning !== undefined) (sets.push('warning = ?'), params.push(p.warning));
    if (p.error !== undefined) (sets.push('error = ?'), params.push(p.error));
    db.run(`UPDATE shots SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    insertEvent(db, {
      episodeId: cur.episodeId,
      shotId: id,
      type: 'shot.status',
      payload: {
        id,
        chunkId: cur.chunkId,
        from: cur.status,
        to: next.status,
        event,
        attempt: next.attempt,
        ...(p.error ? { error: p.error } : {}),
        ...(p.warning ? { warning: p.warning } : {}),
      },
    });
    return getShot(db, id)!;
  });
}

/** Shots of an episode in playback order (chunk idx, then shot idx), each with its 1-based `seq`. */
export function listShotsOrdered(db: Db, episodeId: string): (Shot & { chunkIdx: number; seq: number })[] {
  return db
    .all<ShotRow & { chunk_idx: number }>(
      `SELECT s.*, c.idx AS chunk_idx FROM shots s JOIN chunks c ON c.id = s.chunk_id
        WHERE s.episode_id = ? ORDER BY c.idx, s.idx`,
      episodeId,
    )
    .map((r, i) => ({ ...mapShot(r), chunkIdx: r.chunk_idx, seq: i + 1 }));
}

/**
 * Replaces a shot in TIMING by its children in one transaction (PLAN section 8, PLAN-PHASE3 C1): the parent row is
 * deleted (its steps cascade), the children are inserted PENDING between the parent's idx and the next shot's idx
 * with `parent_shot_id` = the parent's id; one `shot.split` event. The caller removes the parent's folder after commit.
 */
export function splitShot(db: Db, parentId: string, specs: ShotSpec[]): Shot[] {
  return db.tx(() => {
    const parent = getShot(db, parentId);
    if (!parent) throw new NotFoundError('shot', parentId);
    shotTransition({ kind: parent.kind, status: parent.status, attempt: parent.attempt }, 'SPLIT'); // throws if illegal
    const next = db.get<{ idx: number | null }>('SELECT MIN(idx) AS idx FROM shots WHERE chunk_id = ? AND idx > ?', parent.chunkId, parent.idx);
    const end = next?.idx ?? parent.idx + 1000;
    const gap = end - parent.idx;
    if (gap < specs.length) throw new Error(`no room to split shot ${parentId}`);
    db.run('DELETE FROM shots WHERE id = ?', parentId);
    const children = specs.map((spec, i) =>
      createShot(db, {
        episodeId: parent.episodeId,
        chunkId: parent.chunkId,
        idx: parent.idx + Math.floor((gap * i) / specs.length),
        spec,
        parentShotId: parentId,
      }),
    );
    insertEvent(db, {
      episodeId: parent.episodeId,
      shotId: parentId,
      type: 'shot.split',
      payload: { id: parentId, chunkId: parent.chunkId, children: children.map((c) => c.id) },
    });
    return children;
  });
}
