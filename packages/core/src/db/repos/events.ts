import { nowIso, type Db, type EventRow } from '../client';

export const EVENT_TYPES = [
  'episode.status',
  'chunk.status',
  'shot.status',
  'step.status',
  'cost.updated',
  'screenplay.progress',
  'media.updated',
  'shot.split',
  'runner.state',
  'health.changed',
  'log',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export type AppEvent = {
  id: number;
  episodeId: string | null;
  shotId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

export function toAppEvent(r: EventRow): AppEvent {
  return {
    id: r.id,
    episodeId: r.episode_id,
    shotId: r.shot_id,
    type: r.type,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    createdAt: r.created_at,
  };
}

/**
 * What a site (visitor) stream may carry of each event type (REVIEW-PIPELINE item 5): an allowlist of payload keys,
 * default deny. Codes and ids only: no free text (`pauseReason`, `error`, Magnific or moderation messages) and no
 * credit, estimate or cap number. Unknown event types are dropped. Admin streams carry the full row.
 */
export const SITE_EVENT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'episode.status': ['id', 'from', 'to', 'event', 'resumeStatus', 'pauseCode', 'errorCode', 'playable'],
  'chunk.status': ['id', 'idx', 'from', 'to', 'event'],
  'shot.status': ['id', 'chunkId', 'from', 'to', 'event', 'attempt', 'warning'],
  'screenplay.progress': ['id', 'done', 'total'],
  'media.updated': ['id', 'availableMs', 'expectedMs', 'segments', 'ended'],
  'shot.split': ['id', 'chunkId', 'children'],
  'runner.state': ['paused'],
};
const SITE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SITE_CODE_KEYS = new Set(['pauseCode', 'errorCode', 'warning', 'from', 'to', 'event', 'resumeStatus']);

export function toSiteEvent(r: EventRow): AppEvent | null {
  const keys = SITE_EVENT_KEYS[r.type];
  if (!keys) return null;
  const full = toAppEvent(r);
  const payload: Record<string, unknown> = {};
  for (const k of keys) {
    if (!(k in full.payload)) continue;
    const v = full.payload[k];
    // Code-like fields must look like codes (a status or snake_case code); anything else is dropped.
    if (SITE_CODE_KEYS.has(k) && v !== null && !(typeof v === 'string' && (SITE_CODE.test(v) || /^[A-Z][A-Z_]{0,31}$/.test(v)))) continue;
    payload[k] = v;
  }
  return { ...full, payload };
}

export function insertEvent(
  db: Db,
  ev: { episodeId?: string | null; shotId?: string | null; type: EventType; payload: Record<string, unknown> },
): EventRow {
  const created_at = nowIso();
  const payload = JSON.stringify(ev.payload);
  const r = db.run(
    'INSERT INTO events (episode_id, shot_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ev.episodeId ?? null,
    ev.shotId ?? null,
    ev.type,
    payload,
    created_at,
  );
  const row: EventRow = {
    id: r.lastInsertRowid,
    episode_id: ev.episodeId ?? null,
    shot_id: ev.shotId ?? null,
    type: ev.type,
    payload,
    created_at,
  };
  db.publish(row);
  return row;
}

/** Events for one episode with id > afterId (SSE replay). Uses events_episode(episode_id, id). */
export function episodeEventsAfter(db: Db, episodeId: string, afterId: number, limit = 1000): EventRow[] {
  return db.all<EventRow>(
    'SELECT * FROM events WHERE episode_id = ? AND id > ? ORDER BY id LIMIT ?',
    episodeId,
    afterId,
    limit,
  );
}

/** All events with id > afterId (lobby/admin stream and log). */
export function eventsAfter(db: Db, afterId: number, limit = 200): EventRow[] {
  return db.all<EventRow>('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?', afterId, limit);
}

/** The most recent `limit` events, oldest first. */
export function recentEvents(db: Db, limit = 200): EventRow[] {
  return db
    .all<EventRow>('SELECT * FROM events ORDER BY id DESC LIMIT ?', limit)
    .reverse();
}

export function lastEventId(db: Db): number {
  return db.get<{ id: number | null }>('SELECT MAX(id) AS id FROM events')?.id ?? 0;
}
