import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import type { Lang } from './i18n/langs';

/**
 * "Surprise me" (DECISIONS 2026-12-12 night, item 10). The button shows ONLY when the server says it is enabled: an
 * older server (no route: 404), the admin kill switch or any error hides it. It never submits anything: the idea goes
 * into the field, where the visitor can change it.
 */
export function surpriseShown(resp: unknown): boolean {
  return !!resp && typeof resp === 'object' && (resp as { enabled?: unknown }).enabled === true;
}

/** Body of the request: the UI language and the chosen genre id, nothing typed by the visitor. */
export function surpriseBody(lang: Lang, genre: string | null | undefined): { lang: Lang; genre?: string } {
  return genre ? { lang, genre } : { lang };
}

/** Pause before the one automatic retry (a dropped tunnel usually comes back within seconds). */
export const SURPRISE_RETRY_MS = 2000;

/**
 * A connection problem, not an answer from our server: the request failed (fetch rejected), or what came back was not
 * our JSON (a Cloudflare / proxy HTML page: `api()` then has no error code and uses 'error'). Coded answers of the
 * endpoint (`surprise_failed`, limits, busy, disabled, unavailable) are real answers and are never retried.
 */
export function isConnectionProblem(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true;
  return e.code === 'error';
}

/** Thrown (as an ApiError, so the status line translates it) when the connection failed twice. */
export const connectionError = () => new ApiError(0, 'surprise_connection', 'Connection problem.');

type Call = (method: 'POST', path: string, body: unknown) => Promise<unknown>;

/**
 * One idea: POST /api/surprise, retried ONCE after SURPRISE_RETRY_MS on a connection problem (also a 2xx that is not
 * a JSON object with an idea string). A second connection problem -> `surprise_connection`. When the first request
 * did reach the server, the retry may meet `surprise_busy`: after a connection problem that is still reported as the
 * connection problem. Real failures of the generation keep their own code (`surprise_failed` = "no idea").
 */
export async function requestSurprise(
  lang: Lang,
  genre: string | null | undefined,
  deps: { call?: Call; sleep?: (ms: number) => Promise<void>; alive?: () => boolean } = {},
): Promise<string> {
  const call: Call = deps.call ?? ((m, p, b) => api(m, p, b));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const once = async (): Promise<string> => {
    const r = await call('POST', '/surprise', surpriseBody(lang, genre));
    const idea = r && typeof r === 'object' ? (r as { idea?: unknown }).idea : undefined;
    if (typeof idea === 'string' && idea.trim()) return idea.trim();
    // A 2xx that is not our answer (proxy page, cut body): treated like a dropped connection.
    if (!r || typeof r !== 'object') throw new TypeError('not json');
    throw new ApiError(502, 'surprise_failed', 'Empty idea.');
  };
  try {
    return await once();
  } catch (e) {
    if (!isConnectionProblem(e)) throw e;
  }
  await sleep(SURPRISE_RETRY_MS);
  // The page went away meanwhile: no second request.
  if (deps.alive && !deps.alive()) throw connectionError();
  try {
    return await once();
  } catch (e) {
    if (isConnectionProblem(e) || (e instanceof ApiError && e.code === 'surprise_busy')) throw connectionError();
    throw e;
  }
}

export function useSurprise(lang: Lang, genre: string | null, onIdea: (idea: string) => void) {
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    api('GET', '/surprise')
      .then((r) => live.current && setShown(surpriseShown(r)))
      .catch(() => live.current && setShown(false));
    return () => {
      live.current = false;
    };
  }, []);
  const run = useCallback(() => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setDone(false);
    requestSurprise(lang, genre, { alive: () => live.current })
      .then((idea) => {
        if (!live.current) return;
        onIdea(idea);
        setDone(true);
      })
      .catch((e: unknown) => {
        if (!live.current) return;
        setError(e);
        // The admin switched it off meanwhile: the button goes away.
        if ((e as { code?: string }).code === 'surprise_disabled') setShown(false);
      })
      .finally(() => live.current && setBusy(false));
  }, [busy, lang, genre, onIdea]);
  return { shown, busy, error, done, run };
}
