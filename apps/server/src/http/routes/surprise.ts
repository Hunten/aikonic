import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GENRES } from '@serial/core/catalog';
import type { Db } from '@serial/core/db/client';
import { insertLlmCall } from '@serial/core/db/repos/llmCalls';
import { recordSurpriseCall, setSurpriseEnabled, surpriseBlock, surpriseCounts, surpriseEnabled, SURPRISE_LIMITS } from '@serial/core/db/repos/surprise';
import type { Env } from '@serial/core/env';
import { ClaudeCliLLMProvider } from '@serial/core/providers/claude-cli/provider';
import { NeedsHumanError, PermanentStepError, RateLimitError, type LLMProvider } from '@serial/core/providers/types';
import { generateSurpriseIdea, SurpriseFailedError } from '@serial/core/surprise';
import { sessionKey, siteSessionValue } from '../auth';
import { HttpError } from '../errors';

/**
 * "Surprise me" (DECISIONS 2026-12-12 night, item 10). Behind the site session (default-deny hook). Order: kill switch,
 * body (only a genre id from the fixed list and the UI language: no free text), one call in flight per session (and a
 * few overall), the DB rate limits, then the call is RESERVED (counted) before `claude -p` starts, so failures count.
 * The admin toggle lives in the settings table (no restart), default ON.
 */
const ids = GENRES.map((g) => g.id) as [string, ...string[]];
export const SurpriseBody = z.object({ lang: z.enum(['en', 'ro']), genre: z.enum(ids).nullable().optional() }).strict();
/** Calls running at the same time for everyone (the plan is shared with the films). */
export const SURPRISE_MAX_INFLIGHT = 3;

/** The LLM for this server: `claude -p` when the screenplay uses it; null (canned ideas) in mock mode. */
export function defaultSurpriseLlm(env: Env): LLMProvider | null {
  return env.providers.llm === 'claude-cli' ? new ClaudeCliLLMProvider({ env }) : null;
}

/**
 * Why a surprise call failed, as a short code for the server log. Never the error text: some messages carry up to
 * 300 characters of the model's answer (a refusal), and the log must not hold idea text.
 */
export function surpriseFailureReason(e: unknown): string {
  if (e instanceof RateLimitError) return 'rate_limit';
  if (e instanceof NeedsHumanError) return 'needs_human';
  if (e instanceof SurpriseFailedError) return 'too_short';
  if (e instanceof PermanentStepError) return e.code === 'screenplay_invalid' ? 'schema' : (e.code ?? 'permanent');
  const msg = e instanceof Error ? e.message : '';
  if (msg.startsWith('claude -p timed out')) return 'timeout';
  const m = /^claude -p failed \(([a-z0-9_]+)\)/.exec(msg);
  return m ? m[1]! : 'error';
}

/** The one log line per surprise call: language, genre id, duration, outcome. No idea text, no session. */
export function surpriseLogEntry(o: { lang: string; genre: string | null; durationMs: number; error?: unknown }) {
  return {
    surprise: { lang: o.lang, genre: o.genre, durationMs: o.durationMs, ok: o.error === undefined, ...(o.error === undefined ? {} : { reason: surpriseFailureReason(o.error) }) },
  };
}

export function registerSurpriseRoutes(app: FastifyInstance, deps: { env: Env; db: Db; surpriseLlm?: LLMProvider | null }): void {
  const { env, db } = deps;
  const llm = deps.surpriseLlm === undefined ? defaultSurpriseLlm(env) : deps.surpriseLlm;
  const inflight = new Set<string>();

  app.get('/api/surprise', async () => ({ enabled: surpriseEnabled(db) }));

  app.post('/api/surprise', async (req) => {
    if (!surpriseEnabled(db)) throw new HttpError(503, 'surprise_disabled', 'Surprise me is switched off.');
    const parsed = SurpriseBody.safeParse(req.body ?? {});
    if (!parsed.success) throw new HttpError(400, 'bad_request', 'Invalid request.');
    const value = siteSessionValue(req, db);
    if (!value) throw new HttpError(401, 'unauthorized', 'Sign-in required.');
    const key = sessionKey(value);
    if (inflight.has(key) || inflight.size >= SURPRISE_MAX_INFLIGHT) throw new HttpError(429, 'surprise_busy', 'An idea is already being written.', { 'Retry-After': '5' }, { retryAfterSec: 5 });
    const block = surpriseBlock(db, key);
    if (block) {
      throw new HttpError(429, `surprise_limit_${block.scope}`, `Surprise limit reached (${block.scope}: ${block.limit}).`, { 'Retry-After': String(block.retryAfterSec) }, { limit: block.limit, retryAfterSec: block.retryAfterSec });
    }
    recordSurpriseCall(db, key);
    inflight.add(key);
    const started = Date.now();
    const logBase = { lang: parsed.data.lang, genre: parsed.data.genre ?? null };
    try {
      const idea = await generateSurpriseIdea({
        llm,
        input: { lang: parsed.data.lang, genre: parsed.data.genre ?? null },
        onCall: (rec) => insertLlmCall(db, null, rec),
      });
      req.log.info(surpriseLogEntry({ ...logBase, durationMs: Date.now() - started }), 'surprise idea ok');
      return { idea };
    } catch (e) {
      req.log.warn(surpriseLogEntry({ ...logBase, durationMs: Date.now() - started, error: e }), 'surprise idea failed');
      if (e instanceof RateLimitError) throw new HttpError(503, 'surprise_unavailable', 'Claude is busy right now.');
      throw new HttpError(502, 'surprise_failed', 'No idea came back.');
    } finally {
      inflight.delete(key);
    }
  });

  /** Admin: the kill switch and today's use. */
  app.get('/api/admin/surprise', async () => ({ enabled: surpriseEnabled(db), used: surpriseCounts(db, null), limits: SURPRISE_LIMITS }));
  app.post('/api/admin/surprise', async (req) => {
    const b = z.object({ enabled: z.boolean() }).strict().safeParse(req.body ?? {});
    if (!b.success) throw new HttpError(400, 'bad_request', 'Invalid request.');
    setSurpriseEnabled(db, b.data.enabled);
    return { enabled: surpriseEnabled(db) };
  });
}
