import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/api';
import { errorText } from '../src/lib/errors';
import type { T } from '../src/lib/i18n';
import { format, type Params } from '../src/lib/i18n/core';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';

function tOf(dict: Record<string, string>, lang: 'en' | 'ro'): T {
  const t = ((k: string, p?: Params) => format(dict[k] ?? k, p)) as T;
  t.dyn = (k, fb, p) => (dict[k] === undefined ? fb : format(dict[k]!, p));
  t.lang = lang;
  t.locale = lang;
  return t;
}

describe('creation-limit messages (L1)', () => {
  it('EN and RO name the limit and the wait for each scope', () => {
    for (const [dict, lang] of [[en, 'en'], [ro, 'ro']] as const) {
      const t = tOf(dict, lang);
      for (const scope of ['session', 'hour', 'day']) {
        const text = errorText(t, new ApiError(429, `create_limit_${scope}`, 'x', { limit: 3, retryAfterSec: 1500 }));
        expect(text, `${lang} ${scope}`).toContain('3');
        expect(text, `${lang} ${scope}`).toContain('25 min');
        expect(text).not.toBe(dict['error.generic']);
      }
      expect(errorText(t, new ApiError(429, 'create_limit_day', 'x', { limit: 20, retryAfterSec: 5 * 3600 }))).toContain('5 h');
    }
  });

  it('the home form and the wizard ask /create-quota and show the note', () => {
    for (const page of ['Home', 'Wizard']) {
      const src = readFileSync(new URL(`../src/pages/${page}.tsx`, import.meta.url), 'utf8');
      expect(src, page).toMatch(/'\/create-quota'/);
      expect(src, page).toMatch(/createLimitText/);
      expect(src, page).toMatch(/className="limit-note/);
    }
  });
});
