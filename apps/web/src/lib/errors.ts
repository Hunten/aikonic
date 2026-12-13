import { ApiError } from './api';
import type { T } from './i18n';

/** "about 12 min" / "about 3 h" for a wait in seconds. */
export function waitText(t: T, sec: number): string {
  const min = Math.max(1, Math.ceil(sec / 60));
  return min <= 90 ? t('unit.min', { n: min }) : t('unit.hours', { n: Math.ceil(min / 60) });
}

/** Text of a creation-limit code (`create_limit_session|hour|day`, L1) with its numbers. */
export function createLimitText(t: T, code: string, limit: number | undefined, retryAfterSec: number | undefined): string {
  return t.dyn(`error.${code}`, t('error.generic'), { limit: limit ?? '?', wait: waitText(t, retryAfterSec ?? 3600) });
}

/** Server errors are shown by code (`error.<code>`); the English server message is only a fallback. */
export function errorText(t: T, err: unknown): string {
  if (err instanceof ApiError && err.code.startsWith('create_limit_')) {
    return createLimitText(t, err.code, err.details.limit, err.details.retryAfterSec);
  }
  if (err instanceof ApiError) return t.dyn(`error.${err.code}`, t('error.generic'));
  return t('error.network');
}
