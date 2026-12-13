import type { Lang } from './langs';

export const LANG_KEY = 'aik.lang';

/** Default language: the saved choice, else the browser's first language if it is ro*, else English. */
export function initialLang(saved: string | null, browser: readonly string[]): Lang {
  if (saved === 'en' || saved === 'ro') return saved;
  return (browser[0] ?? '').toLowerCase().startsWith('ro') ? 'ro' : 'en';
}

export type Params = Record<string, string | number>;

/** Fills `{name}` placeholders. */
export function format(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (params[k] !== undefined ? String(params[k]) : m));
}
