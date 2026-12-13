import type { Db } from '../client';
import { getSetting, setSetting } from './settings';

/**
 * "Surprise me" (DECISIONS 2026-12-12 night, item 10): rate limits and the admin kill switch, both in the database
 * (no restart). Limits protect the Claude plan: a few per session in a short window and a daily total for everyone.
 */
export type SurpriseLimits = { perSession: number; sessionWindowMs: number; perDay: number };
export const SURPRISE_LIMITS: SurpriseLimits = { perSession: 5, sessionWindowMs: 10 * 60_000, perDay: 100 };
export const SURPRISE_DAY_MS = 24 * 3600_000;
export const SURPRISE_SETTING = 'surprise_enabled';

/** Default ON: only an explicit '0' turns it off. */
export function surpriseEnabled(db: Db): boolean {
  return getSetting(db, SURPRISE_SETTING) !== '0';
}
export function setSurpriseEnabled(db: Db, on: boolean): void {
  setSetting(db, SURPRISE_SETTING, on ? '1' : '0');
}

export type SurpriseBlock = { scope: 'session' | 'day'; limit: number; retryAfterSec: number };

export function surpriseCounts(db: Db, sessionId: string | null, limits = SURPRISE_LIMITS, now = Date.now()): { session: number; day: number } {
  const day = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM surprise_calls WHERE created_at > ?', now - SURPRISE_DAY_MS)?.n ?? 0;
  const session = sessionId
    ? (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM surprise_calls WHERE session_id = ? AND created_at > ?', sessionId, now - limits.sessionWindowMs)?.n ?? 0)
    : 0;
  return { session, day };
}

/** The first limit reached (with the seconds until a slot frees up), or null. */
export function surpriseBlock(db: Db, sessionId: string, limits = SURPRISE_LIMITS, now = Date.now()): SurpriseBlock | null {
  const c = surpriseCounts(db, sessionId, limits, now);
  const wait = (t: number | undefined, window: number) => Math.max(1, Math.ceil(((t ?? now) + window - now) / 1000));
  if (c.day >= limits.perDay) {
    const t = db.get<{ t: number }>(
      'SELECT created_at AS t FROM surprise_calls WHERE created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?',
      now - SURPRISE_DAY_MS,
      limits.perDay - 1,
    )?.t;
    return { scope: 'day', limit: limits.perDay, retryAfterSec: wait(t, SURPRISE_DAY_MS) };
  }
  if (c.session >= limits.perSession) {
    const t = db.get<{ t: number }>(
      'SELECT created_at AS t FROM surprise_calls WHERE session_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?',
      sessionId,
      now - limits.sessionWindowMs,
      limits.perSession - 1,
    )?.t;
    return { scope: 'session', limit: limits.perSession, retryAfterSec: wait(t, limits.sessionWindowMs) };
  }
  return null;
}

/** Reserves one call (before the process starts); rows older than a day are dropped. */
export function recordSurpriseCall(db: Db, sessionId: string, now = Date.now()): void {
  db.run('INSERT INTO surprise_calls (session_id, created_at) VALUES (?, ?)', sessionId, now);
  db.run('DELETE FROM surprise_calls WHERE created_at <= ?', now - 2 * SURPRISE_DAY_MS);
}
