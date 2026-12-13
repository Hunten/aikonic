import type { Db } from '../client';

export const HOUR_MS = 3600_000;
export const DAY_MS = 24 * HOUR_MS;

export type CreationLimits = { perSessionHour: number; perHour: number; perDay: number };
export type CreationScope = 'session' | 'hour' | 'day';
export type CreationCounts = { session: number; hour: number; day: number };

/** Counts of the rolling windows (last hour for this session, last hour and last 24 h for everyone). */
export function creationCounts(db: Db, sessionId: string | null, now = Date.now()): CreationCounts {
  const row = db.get<{ hour: number; day: number }>(
    'SELECT COALESCE(SUM(created_at > ?), 0) AS hour, COUNT(*) AS day FROM episode_creations WHERE created_at > ?',
    now - HOUR_MS,
    now - DAY_MS,
  );
  const session = sessionId
    ? (db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM episode_creations WHERE session_id = ? AND created_at > ?',
        sessionId,
        now - HOUR_MS,
      )?.n ?? 0)
    : 0;
  return { session, hour: row?.hour ?? 0, day: row?.day ?? 0 };
}

/** Sessions that created something in the last hour (admin view). */
export function activeCreatorSessions(db: Db, now = Date.now()): number {
  return (
    db.get<{ n: number }>('SELECT COUNT(DISTINCT session_id) AS n FROM episode_creations WHERE created_at > ?', now - HOUR_MS)
      ?.n ?? 0
  );
}

/**
 * The first limit that is reached, with the seconds until one slot frees up (the oldest row of that window leaves
 * it), or null when a new episode may be created.
 */
export function creationBlock(
  db: Db,
  sessionId: string | null,
  limits: CreationLimits,
  now = Date.now(),
): { scope: CreationScope; retryAfterSec: number; limit: number } | null {
  const c = creationCounts(db, sessionId, now);
  const wait = (sql: string, window: number, ...params: (string | number)[]) => {
    const oldest = db.get<{ t: number }>(sql, ...params)?.t ?? now;
    return Math.max(1, Math.ceil((oldest + window - now) / 1000));
  };
  // The n-th newest row inside the window decides when the count drops below the limit.
  if (c.day >= limits.perDay) {
    return {
      scope: 'day',
      limit: limits.perDay,
      retryAfterSec: wait(
        'SELECT created_at AS t FROM episode_creations WHERE created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?',
        DAY_MS,
        now - DAY_MS,
        limits.perDay - 1,
      ),
    };
  }
  if (c.hour >= limits.perHour) {
    return {
      scope: 'hour',
      limit: limits.perHour,
      retryAfterSec: wait(
        'SELECT created_at AS t FROM episode_creations WHERE created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?',
        HOUR_MS,
        now - HOUR_MS,
        limits.perHour - 1,
      ),
    };
  }
  if (sessionId && c.session >= limits.perSessionHour) {
    return {
      scope: 'session',
      limit: limits.perSessionHour,
      retryAfterSec: wait(
        'SELECT created_at AS t FROM episode_creations WHERE session_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?',
        HOUR_MS,
        sessionId,
        now - HOUR_MS,
        limits.perSessionHour - 1,
      ),
    };
  }
  return null;
}

export function recordCreation(db: Db, sessionId: string, now = Date.now()): void {
  db.run('INSERT INTO episode_creations (session_id, created_at) VALUES (?, ?)', sessionId, now);
  // Rows older than the longest window are never read again.
  db.run('DELETE FROM episode_creations WHERE created_at <= ?', now - 2 * DAY_MS);
}
