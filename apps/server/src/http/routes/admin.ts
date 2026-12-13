import type { FastifyInstance } from 'fastify';
import type { Db } from '@serial/core/db/client';
import { eventsAfter, lastEventId, recentEvents, toAppEvent } from '@serial/core/db/repos/events';
import { activeCreatorSessions, creationCounts } from '@serial/core/db/repos/creations';
import { getSetting, setSetting } from '@serial/core/db/repos/settings';
import { dayStart, spentByEpisode, spentToday } from '@serial/core/db/repos/creditSpend';
import { listEpisodes } from '@serial/core/db/repos/episodes';
import { mcpLaunchCounts } from '@serial/core/db/repos/llmCalls';
import { creationLimitsFromEnv } from '@serial/core/runner/actions';
import { SESSIONS_VALID_AFTER } from '../auth';
import type { Env } from '@serial/core/env';
import { runHealthChecks, type CommandRunner } from '@serial/core/health/checks';
import type { Runner } from '@serial/core/runner/runner';
import { lastEventIdOf, openSse, type SseHub } from '../sse';

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { env: Env; db: Db; runner: Runner; dataDir: string; hub: SseHub; healthRunner?: CommandRunner; heartbeatMs?: number },
): void {
  const { env, db, runner, dataDir, hub } = deps;

  /** Every event, including the admin-only `log` and `health.changed` (the site stream drops those). */
  app.get('/api/admin/events', async (req, reply) => {
    openSse({
      req,
      reply,
      db,
      hub,
      afterId: lastEventIdOf(req),
      replay: (after) => eventsAfter(db, after, 1000),
      currentMaxId: () => lastEventId(db),
      filter: () => true,
      heartbeatMs: deps.heartbeatMs,
    });
  });

  app.get('/api/admin/health', async () => {
    const checks = await runHealthChecks({
      env,
      dataDir,
      run: deps.healthRunner,
      lastRateLimitAt: getSetting(db, 'last_rate_limit_at') ?? null,
    });
    return { checks, runnerPaused: runner.isPaused, checkedAt: new Date().toISOString() };
  });

  app.post('/api/admin/runner/pause', async () => {
    runner.pauseAll();
    return { runnerPaused: true };
  });

  app.post('/api/admin/runner/resume', async () => {
    runner.resumeAll();
    runner.wake();
    return { runnerPaused: false };
  });

  /** Signs out every site session (all jurors); admin sessions stay. Only here, never on a user page (M2). */
  app.post('/api/admin/sessions/revoke-all', async () => {
    setSetting(db, SESSIONS_VALID_AFTER, String(Date.now()));
    return { ok: true };
  });

  /** Creation counters (L1): everyone in the last hour / 24 h, sessions that created in the last hour, the limits. */
  app.get('/api/admin/creations', async () => {
    const c = creationCounts(db, null);
    return { hour: c.hour, day: c.day, sessionsLastHour: activeCreatorSessions(db), limits: creationLimitsFromEnv(env) };
  });

  app.get('/api/admin/log', async (req) => {
    const after = Number((req.query as { after?: string }).after ?? NaN);
    const rows = Number.isInteger(after) && after >= 0 ? eventsAfter(db, after, 200) : recentEvents(db, 200);
    return { events: rows.map(toAppEvent) };
  });

  /**
   * Magnific credits (DECISIONS 2026-12-12): spent today against the daily cap, the film cap, spend per episode (from
   * the ledger, deleted films included as "deleted"), and the `claude -p` launches that drove the MCP (today / all).
   */
  app.get('/api/admin/credits', async () => {
    const titles = new Map(listEpisodes(db).map((e) => [e.id, e.title]));
    const per = [...spentByEpisode(db)].map(([id, credits]) => ({ id, title: titles.get(id) ?? null, deleted: !titles.has(id), credits }));
    const midnight = new Date(dayStart()).toISOString();
    return {
      today: spentToday(db),
      dayCap: env.MAX_CREDITS_PER_DAY,
      filmCap: env.MAX_CREDITS_PER_EPISODE,
      perEpisode: per,
      launches: { today: mcpLaunchCounts(db, midnight), total: mcpLaunchCounts(db, '') },
      providerMode: env.PROVIDER_MODE,
    };
  });

  /** Claude usage per episode (llm_calls), one grouped query. */
  app.get('/api/admin/usage', async () => {
    const rows = db.all<{
      episode_id: string | null;
      title: string | null;
      calls: number;
      failed: number;
      input_tokens: number;
      cache_write_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      duration_ms: number;
    }>(
      `SELECT l.episode_id, e.title, COUNT(*) AS calls, SUM(l.ok = 0) AS failed,
              COALESCE(SUM(l.input_tokens),0) AS input_tokens, COALESCE(SUM(l.cache_write_tokens),0) AS cache_write_tokens,
              COALESCE(SUM(l.cache_read_tokens),0) AS cache_read_tokens, COALESCE(SUM(l.output_tokens),0) AS output_tokens,
              COALESCE(SUM(l.duration_ms),0) AS duration_ms
         FROM llm_calls l LEFT JOIN episodes e ON e.id = l.episode_id
        GROUP BY l.episode_id ORDER BY MAX(l.id) DESC`,
    );
    return { usage: rows };
  });
}
