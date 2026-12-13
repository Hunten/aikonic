/**
 * Every pattern used to classify `claude -p` failures lives here (PLAN section 7, PLAN-NEXT B4).
 * [unverified] The exact wording of a subscription usage limit and of an expired login in print mode has not been
 * seen yet: each raw result envelope is stored under `data/episodes/<id>/llm/` so these can be corrected from evidence.
 */

/** Usage / rate limit wording (case-insensitive). */
export const LIMIT_PATTERNS: RegExp[] = [
  /usage limit/i,
  /rate limit/i,
  /limit reached/i,
  /limit will reset/i,
  /resets? at \d/i,
  /too many requests/i,
  /quota/i,
  /\b429\b/,
  /overloaded/i,
];

/** Logged out, expired or rejected login. */
export const LOGIN_PATTERNS: RegExp[] = [
  /not logged in/i,
  /please (run )?\/?login/i,
  /claude (auth )?login/i,
  /invalid api key/i,
  /oauth token (has )?expired/i,
  /authentication[_ ]error/i,
  /credentials? (have |has )?expired/i,
  /\b401\b/,
];

export type FailureKind = 'rate_limit' | 'login' | 'transient';

/** Classifies a failed invocation from its HTTP-like status (if any) and every text it produced. */
export function classifyFailure(status: number | undefined, ...texts: (string | undefined)[]): FailureKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'login';
  const text = texts.filter(Boolean).join('\n');
  if (LOGIN_PATTERNS.some((p) => p.test(text))) return 'login';
  if (LIMIT_PATTERNS.some((p) => p.test(text))) return 'rate_limit';
  return 'transient';
}

/** First 300 characters of an error, for `llm_calls.error` (never prompt text). */
export function shortError(code: string, detail: string): string {
  return `${code}: ${detail}`.replace(/\s+/g, ' ').slice(0, 300);
}
