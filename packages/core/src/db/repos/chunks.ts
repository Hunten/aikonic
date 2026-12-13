import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CHUNK_STATUSES, chunkTransition, type ChunkEvent, type ChunkStatus } from '../../state/chunk';
import { type Db } from '../client';
import { NotFoundError } from './episodes';
import { insertEvent } from './events';

export type ChunkRow = {
  id: string;
  episode_id: string;
  idx: number;
  act: string | null;
  status: string;
  duration_ms: number | null;
};

export type Chunk = {
  id: string;
  episodeId: string;
  idx: number;
  act: string | null;
  status: ChunkStatus;
  durationMs: number | null;
};

const StatusSchema = z.enum(CHUNK_STATUSES);

export function mapChunk(r: ChunkRow): Chunk {
  return {
    id: r.id,
    episodeId: r.episode_id,
    idx: r.idx,
    act: r.act,
    status: StatusSchema.parse(r.status),
    durationMs: r.duration_ms,
  };
}

export function createChunk(db: Db, c: { episodeId: string; idx: number; act: string | null }): Chunk {
  const id = randomUUID();
  db.run(
    "INSERT INTO chunks (id, episode_id, idx, act, status) VALUES (?, ?, ?, ?, 'PENDING')",
    id,
    c.episodeId,
    c.idx,
    c.act,
  );
  return { id, episodeId: c.episodeId, idx: c.idx, act: c.act, status: 'PENDING', durationMs: null };
}

export function getChunk(db: Db, id: string): Chunk | undefined {
  const r = db.get<ChunkRow>('SELECT * FROM chunks WHERE id = ?', id);
  return r ? mapChunk(r) : undefined;
}

/** Chunks of an episode in order (uses the UNIQUE (episode_id, idx) index). */
export function listChunks(db: Db, episodeId: string): Chunk[] {
  return db.all<ChunkRow>('SELECT * FROM chunks WHERE episode_id = ? ORDER BY idx', episodeId).map(mapChunk);
}

export function applyChunkEvent(
  db: Db,
  id: string,
  event: ChunkEvent,
  patch: { durationMs?: number | null } = {},
): Chunk {
  return db.tx(() => {
    const cur = getChunk(db, id);
    if (!cur) throw new NotFoundError('chunk', id);
    const next = chunkTransition(cur.status, event);
    if (patch.durationMs !== undefined) {
      db.run('UPDATE chunks SET status = ?, duration_ms = ? WHERE id = ?', next, patch.durationMs, id);
    } else {
      db.run('UPDATE chunks SET status = ? WHERE id = ?', next, id);
    }
    insertEvent(db, {
      episodeId: cur.episodeId,
      type: 'chunk.status',
      payload: { id, idx: cur.idx, from: cur.status, to: next, event },
    });
    return getChunk(db, id)!;
  });
}
