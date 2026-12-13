import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { en, type MessageKey } from './i18n/en';
import { ro } from './i18n/ro';

import type { Lang } from './i18n/langs';
export type { Lang };
export { LANGS } from './i18n/langs';
import { format, initialLang, LANG_KEY, type Params } from './i18n/core';
export { LANG_KEY };
const DICTS: Record<Lang, Record<MessageKey, string>> = { en, ro };

export type T = {
  (key: MessageKey, params?: Params): string;
  /** For keys built from server ids/codes (status, genre, error code…): falls back when the key is unknown. */
  dyn(key: string, fallback: string, params?: Params): string;
  lang: Lang;
  locale: string;
};

function makeT(lang: Lang): T {
  const dict = DICTS[lang];
  const t = ((key: MessageKey, params?: Params) => format(dict[key] ?? en[key] ?? key, params)) as T;
  t.dyn = (key, fallback, params) => {
    const v = (dict as Record<string, string>)[key];
    return v === undefined ? fallback : format(v, params);
  };
  t.lang = lang;
  t.locale = lang === 'ro' ? 'ro-RO' : 'en-GB';
  return t;
}

const I18nContext = createContext<{ t: T; setLang(l: Lang): void } | null>(null);

function readSaved(): string | null {
  try {
    return localStorage.getItem(LANG_KEY);
  } catch {
    return null;
  }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => initialLang(readSaved(), navigator.languages ?? [navigator.language]));
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem(LANG_KEY, l);
    } catch {
      // storage blocked: the choice lasts for this page only
    }
  }, []);
  const value = useMemo(() => ({ t: makeT(lang), setLang }), [lang, setLang]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT(): T {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useT outside I18nProvider');
  return ctx.t;
}

export function useSetLang(): (l: Lang) => void {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useSetLang outside I18nProvider');
  return ctx.setLang;
}

/** Sets document.title as "<page> · AIKONIC" in the current language. */
export function useTitle(title: string | null): void {
  useEffect(() => {
    document.title = title ? `${title} · AIKONIC` : 'AIKONIC';
  }, [title]);
}
