import type { Db } from '../client';

/**
 * Ledger of Magnific credits actually charged (migration 007). Written whenever a provider reports credits, also for a
 * failed step, and kept when the episode is deleted, so the per-day cap (MAX_CREDITS_PER_DAY) counts real spend.
 */
export function recordSpend(
  db: Db,
  r: { episodeId: string | null; stepId: string | null; step: string; credits: number; at?: number },
): void {
  // Negative rows correct an estimate booked earlier down to the price the tool reported (cost/ledger.ts).
  if (!Number.isFinite(r.credits) || Math.round(r.credits) === 0) return;
  db.run(
    'INSERT INTO credit_spend (episode_id, step_id, step, credits, created_at) VALUES (?, ?, ?, ?, ?)',
    r.episodeId,
    r.stepId,
    r.step,
    Math.round(r.credits),
    r.at ?? Date.now(),
  );
}

/** Start of the local calendar day of `now` (server time zone), epoch ms. */
export function dayStart(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Credits charged since local midnight (uses credit_spend_time). */
export function spentToday(db: Db, now = Date.now()): number {
  const r = db.get<{ c: number | null }>('SELECT SUM(credits) AS c FROM credit_spend WHERE created_at >= ?', dayStart(now));
  return r?.c ?? 0;
}

/** Credits charged per episode (all time), one query; for the admin page. */
export function spentByEpisode(db: Db): Map<string, number> {
  const rows = db.all<{ e: string; c: number }>(
    'SELECT episode_id AS e, SUM(credits) AS c FROM credit_spend WHERE episode_id IS NOT NULL GROUP BY episode_id',
  );
  return new Map(rows.map((r) => [r.e, r.c]));
}
