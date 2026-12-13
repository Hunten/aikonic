import type { LlmCallRecord } from '../../providers/types';
import { nowIso, type Db } from '../client';

export type LlmCallRow = {
  id: number;
  episode_id: string | null;
  purpose: string;
  attempt: number;
  model: string | null;
  input_tokens: number | null;
  cache_write_tokens: number | null;
  cache_read_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  ok: number;
  error: string | null;
  created_at: string;
};

/** One row per claude invocation, success or failure (PLAN-NEXT B7). `error` is a code + <= 300 chars, no prompt. */
export function insertLlmCall(db: Db, episodeId: string | null, rec: LlmCallRecord): void {
  const u = rec.usage;
  db.run(
    `INSERT INTO llm_calls (episode_id, purpose, attempt, model, input_tokens, cache_write_tokens, cache_read_tokens,
       output_tokens, duration_ms, ok, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    episodeId,
    rec.purpose,
    rec.attempt,
    rec.model,
    u.inputTokens ?? null,
    u.cacheWriteTokens ?? null,
    u.cacheReadTokens ?? null,
    u.outputTokens ?? null,
    rec.durationMs,
    rec.ok ? 1 : 0,
    rec.error === null ? null : rec.error.slice(0, 300),
    nowIso(),
  );
}

export function listLlmCalls(db: Db, episodeId: string): LlmCallRow[] {
  return db.all<LlmCallRow>('SELECT * FROM llm_calls WHERE episode_id = ? ORDER BY id', episodeId);
}

export type LlmTotals = { calls: number; inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number };

/** Totals for one episode in one query (uses llm_calls_episode). */
export function llmTotals(db: Db, episodeId: string): LlmTotals {
  const r = db.get<{ calls: number; i: number | null; cw: number | null; cr: number | null; o: number | null }>(
    `SELECT COUNT(*) AS calls, SUM(input_tokens) AS i, SUM(cache_write_tokens) AS cw, SUM(cache_read_tokens) AS cr,
       SUM(output_tokens) AS o FROM llm_calls WHERE episode_id = ?`,
    episodeId,
  );
  return {
    calls: r?.calls ?? 0,
    inputTokens: r?.i ?? 0,
    cacheWriteTokens: r?.cw ?? 0,
    cacheReadTokens: r?.cr ?? 0,
    outputTokens: r?.o ?? 0,
  };
}

/** `claude -p` launches that drove the Magnific MCP (purpose `mcp:<op>:<phase>`), since `sinceIso` (admin counters). */
export function mcpLaunchCounts(db: Db, sinceIso: string): { launches: number; failed: number; submits: number; waits: number } {
  const r = db.get<{ n: number; f: number | null; s: number | null; w: number | null }>(
    `SELECT COUNT(*) AS n, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS f,
       SUM(CASE WHEN purpose LIKE 'mcp:%:submit' THEN 1 ELSE 0 END) AS s,
       SUM(CASE WHEN purpose LIKE 'mcp:%:wait' THEN 1 ELSE 0 END) AS w
     FROM llm_calls WHERE purpose LIKE 'mcp:%' AND created_at >= ?`,
    sinceIso,
  );
  return { launches: r?.n ?? 0, failed: r?.f ?? 0, submits: r?.s ?? 0, waits: r?.w ?? 0 };
}
