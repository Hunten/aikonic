import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/api';
import { enterSubmits, fitHeight } from '../src/lib/autogrow';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { isConnectionProblem, requestSurprise, SURPRISE_RETRY_MS } from '../src/lib/surprise';

/** 2026-12-13: the whole idea visible (auto-growing textarea) and "Surprise me" telling a dropped connection apart. */
const WEB = join(__dirname, '..');
const src = (f: string) => readFileSync(join(WEB, 'src', f), 'utf8');

describe('idea field: an auto-growing textarea', () => {
  it('home hero: textarea, maxlength 600, Enter submits, grows with the text; label kept', () => {
    const p = src('pages/Home.tsx');
    expect(p).toMatch(/<textarea\s+ref=\{input\}/);
    expect(p).not.toMatch(/<input\s+ref=\{input\}/);
    expect(p).toContain('maxLength={IDEA_MAX}');
    expect(p).toContain('const IDEA_MAX = 600;');
    expect(p).toContain('onKeyDown={submitOnEnter}');
    expect(p).toContain('useAutoGrow(idea)');
    expect(p).toContain("aria-label={t('home.ideaLabel')}");
  });
  it('wizard step 1: the same behaviour on the labelled TextArea', () => {
    const p = src('pages/Wizard.tsx');
    expect(p).toContain('ref={promptRef}');
    expect(p).toContain('onKeyDown={submitOnEnter}');
    expect(p).toContain('useAutoGrow(');
    expect(p).toContain('maxLength={cfg.promptMax}');
  });
  it('CSS: no resize handle, no inner scroll, long words wrap; buttons keep one-line height', () => {
    const css = src('styles.css');
    const home = css.slice(css.indexOf('.home form.idea textarea {'), css.indexOf('.home form.idea textarea::placeholder'));
    for (const rule of ['resize: none', 'overflow: hidden', 'overflow-wrap: anywhere']) expect(home).toContain(rule);
    const wiz = css.slice(css.indexOf('textarea#prompt {'));
    for (const rule of ['resize: none', 'overflow: hidden', 'overflow-wrap: anywhere']) expect(wiz.slice(0, 200)).toContain(rule);
    expect(css).toMatch(/\.home form\.idea \{\n {2}display: flex;[\s\S]*?align-items: flex-start;/);
  });
  it('height = content + borders', () => {
    expect(fitHeight({ scrollHeight: 300, offsetHeight: 62, clientHeight: 60 })).toBe(302);
  });
  it('Enter submits; Shift+Enter, IME composition and Alt+Enter do not', () => {
    expect(enterSubmits({ key: 'Enter', shiftKey: false })).toBe(true);
    expect(enterSubmits({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(enterSubmits({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(enterSubmits({ key: 'Enter', shiftKey: false, altKey: true })).toBe(false);
    expect(enterSubmits({ key: 'a', shiftKey: false })).toBe(false);
  });
});

describe('surprise me: connection problems vs a real failure', () => {
  const htmlGateway = () => new ApiError(502, 'error', 'HTTP 502'); // what api() makes of a Cloudflare HTML page
  const offline = () => new TypeError('Failed to fetch');
  function scripted(answers: (unknown | Error)[]) {
    const calls: unknown[] = [];
    const sleeps: number[] = [];
    return {
      calls,
      sleeps,
      deps: {
        call: async (_m: 'POST', _p: string, body: unknown) => {
          calls.push(body);
          const a = answers.shift();
          if (a instanceof Error) throw a;
          return a;
        },
        sleep: async (ms: number) => void sleeps.push(ms),
      },
    };
  }

  it('classifies: fetch rejected or non-JSON answer = connection; coded answers are real answers', () => {
    expect(isConnectionProblem(offline())).toBe(true);
    expect(isConnectionProblem(htmlGateway())).toBe(true);
    expect(isConnectionProblem(new ApiError(530, 'error', 'HTTP 530'))).toBe(true);
    for (const c of ['surprise_failed', 'surprise_unavailable', 'surprise_disabled', 'surprise_busy', 'surprise_limit_session'])
      expect(isConnectionProblem(new ApiError(502, c, 'x'))).toBe(false);
  });
  it('a dropped connection is retried once, after a pause, and the idea arrives', async () => {
    for (const first of [offline(), htmlGateway(), null, 'oops<html>']) {
      const s = scripted([first, { idea: '  A lighthouse keeper.  ' }]);
      expect(await requestSurprise('en', null, s.deps)).toBe('A lighthouse keeper.');
      expect(s.calls).toEqual([{ lang: 'en' }, { lang: 'en' }]);
      expect(s.sleeps).toEqual([SURPRISE_RETRY_MS]);
    }
  });
  it('two connection problems -> surprise_connection (not "no idea"); a busy retry after a drop counts as connection', async () => {
    for (const second of [offline(), htmlGateway(), new ApiError(429, 'surprise_busy', 'busy')]) {
      const s = scripted([htmlGateway(), second]);
      await expect(requestSurprise('ro', 'comedy', s.deps)).rejects.toMatchObject({ code: 'surprise_connection' });
      expect(s.calls).toHaveLength(2);
      expect(s.calls[0]).toEqual({ lang: 'ro', genre: 'comedy' });
    }
  });
  it('a real generation failure is NOT retried and keeps "no idea"; limits and switches are not retried', async () => {
    for (const code of ['surprise_failed', 'surprise_unavailable', 'surprise_disabled', 'surprise_limit_day', 'surprise_busy']) {
      const s = scripted([new ApiError(502, code, 'x')]);
      await expect(requestSurprise('en', null, s.deps)).rejects.toMatchObject({ code });
      expect(s.calls).toHaveLength(1);
      expect(s.sleeps).toHaveLength(0);
    }
    const empty = scripted([{ idea: '   ' }]);
    await expect(requestSurprise('en', null, empty.deps)).rejects.toMatchObject({ code: 'surprise_failed' });
    expect(empty.calls).toHaveLength(1);
  });
  it('page left during the pause: no second request', async () => {
    const s = scripted([offline(), { idea: 'never asked' }]);
    await expect(requestSurprise('en', null, { ...s.deps, alive: () => false })).rejects.toMatchObject({ code: 'surprise_connection' });
    expect(s.calls).toHaveLength(1);
  });
  it('EN/RO connection text, distinct from "no idea"; the status line never falls back to "no idea" for an uncoded error', () => {
    expect(en['error.surprise_connection']).toMatch(/Connection problem/);
    expect(ro['error.surprise_connection']).toMatch(/Problemă de conexiune/);
    expect(en['error.surprise_connection']).not.toBe(en['error.surprise_failed']);
    const s = src('components/Surprise.tsx');
    expect(s).toContain("error.code !== 'error'");
    expect(s).toContain("t('error.surprise_connection')");
    expect(src('lib/surprise.ts')).toContain('requestSurprise(lang, genre, { alive: () => live.current })');
  });
});
