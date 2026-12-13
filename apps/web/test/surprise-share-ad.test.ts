import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { loginState, safeFrom } from '../src/lib/deepLink';
import { adFor } from '../src/lib/library';
import { fillerAction, fillerLoops, fillerOnEnded, fillerSrc } from '../src/lib/player';
import { shareLink, shareUrl, type ShareNav } from '../src/lib/share';
import { surpriseBody, surpriseShown } from '../src/lib/surprise';

/** DECISIONS 2026-12-12 night, items 10-12: Surprise me, Share, the intro + "YOUR AD HERE" waiting sequence. */
const WEB = join(__dirname, '..');
const src = (f: string) => readFileSync(join(WEB, 'src', f), 'utf8');

describe('surprise me (web)', () => {
  it('shown only when the server explicitly says enabled (older server, kill switch, errors: hidden)', () => {
    expect(surpriseShown({ enabled: true })).toBe(true);
    for (const r of [{ enabled: false }, {}, null, undefined, 'yes', { enabled: 'true' }]) expect(surpriseShown(r)).toBe(false);
  });
  it('sends only the UI language and a genre id, never the field text', () => {
    expect(surpriseBody('ro', null)).toEqual({ lang: 'ro' });
    expect(surpriseBody('en', 'comedy')).toEqual({ lang: 'en', genre: 'comedy' });
  });
  it('home and wizard step 1: a secondary button that fills the field and never submits', () => {
    for (const f of ['pages/Home.tsx', 'pages/Wizard.tsx']) {
      const p = src(f);
      expect(p).toContain('useSurprise(');
      expect(p).toContain('<SurpriseButton');
      expect(p).toContain('surprise.shown ?');
    }
    const b = src('components/Surprise.tsx');
    expect(b).toContain('type="button"');
    expect(b).toContain('aria-busy');
    expect(src('pages/Wizard.tsx')).toContain('step === 0 && surprise.shown');
    expect(src('pages/Wizard.tsx')).toContain('brief.genre || null');
  });
  it('EN/RO texts for the button and every error code of the endpoint', () => {
    for (const k of ['surprise.button', 'surprise.busy', 'error.surprise_limit_session', 'error.surprise_limit_day', 'error.surprise_busy', 'error.surprise_disabled', 'error.surprise_unavailable', 'error.surprise_failed'] as const) {
      expect(en[k]).toBeTruthy();
      expect(ro[k]).toBeTruthy();
    }
    expect(ro['surprise.button']).toBe('Surprinde-mă');
    expect(en['surprise.button']).toBe('Surprise me');
  });
});

describe('share (web)', () => {
  const ID = '0b7e3c1a-1111-4222-8333-444455556666';
  it('the link is the canonical watch page only', () => {
    expect(shareUrl('https://example.com', `/watch/e/${ID}`)).toBe(`https://example.com/watch/e/${ID}`);
    expect(shareUrl('https://example.com', '/watch/l/raionul-de-noapte')).toBe('https://example.com/watch/l/raionul-de-noapte');
    expect(shareUrl('https://example.com', '/lobby')).toBeNull();
    expect(shareUrl('https://example.com', '/api/library/x/video.mp4')).toBeNull();
  });
  const data = { title: 'T', text: 'x', url: 'https://example.com/watch/l/a' };
  it('system share sheet first; closing it is a cancel (no copy)', async () => {
    const copied: string[] = [];
    const clip = { writeText: async (s: string) => void copied.push(s) };
    expect(await shareLink({ share: async () => {}, clipboard: clip }, data)).toBe('shared');
    const abort = Object.assign(new Error('x'), { name: 'AbortError' });
    expect(await shareLink({ share: async () => Promise.reject(abort), clipboard: clip }, data)).toBe('cancelled');
    expect(copied).toEqual([]);
  });
  it('no share sheet or a refused one: copy; a refused clipboard: the link in a field', async () => {
    const copied: string[] = [];
    const clip = { writeText: async (s: string) => void copied.push(s) };
    expect(await shareLink({ clipboard: clip }, data)).toBe('copied');
    expect(await shareLink({ share: async () => Promise.reject(new Error('NotAllowed')), clipboard: clip }, data)).toBe('copied');
    expect(await shareLink({ share: async () => {}, canShare: () => false, clipboard: clip }, data)).toBe('copied');
    expect(copied).toEqual([data.url, data.url, data.url]);
    const bad: ShareNav = { clipboard: { writeText: async () => Promise.reject(new Error('denied')) } };
    expect(await shareLink(bad, data)).toBe('manual');
    expect(await shareLink({}, data)).toBe('manual');
  });
  it('share UI: no download anywhere, no password note, inside the player box', () => {
    const p = src('components/WatchPlayer.tsx');
    expect(p).not.toMatch(/download/i);
    expect(p).toContain('wp-share-panel');
    // The site is open (owner decision 2026-12-13): the share texts promise no password.
    for (const k of ['share.copied', 'share.manual', 'share.note'] as const) {
      expect(en[k]).not.toMatch(/password/);
      expect(ro[k]).not.toMatch(/parola/);
    }
    expect(ro['share.button']).toBe('Distribuie');
  });
});

describe('deep link through the login', () => {
  it('safeFrom: in-app paths only', () => {
    expect(safeFrom('/watch/l/raionul-de-noapte')).toBe('/watch/l/raionul-de-noapte');
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)', '/login', '/login?x=1', null, 3, '/a\nb']) {
      expect(safeFrom(bad)).toBe('/');
    }
  });
  it('the 401 handler and RequireAuth both carry the page the visitor wanted', () => {
    expect(loginState('/watch/e/abc', '')).toEqual({ from: '/watch/e/abc' });
    const m = src('main.tsx');
    expect(m).toContain("navigate('/login', { replace: true, state: loginState(window.location.pathname, window.location.search) });");
    expect(m).toContain("if (window.location.pathname === '/login') return;");
    expect(m).toContain('state={loginState(location.pathname, location.search)}');
    expect(src('pages/Login.tsx')).toContain('navigate(safeFrom(');
  });
});

describe('waiting sequence: intro once, then the ad on loop, then the film', () => {
  const base = { filler: true, filmReady: false, hasAd: true };
  it('the intro plays once (no loop) and is followed by the ad; the ad loops', () => {
    expect(fillerLoops({ ...base, stage: 'intro' })).toBe(false);
    expect(fillerOnEnded({ ...base, stage: 'intro' })).toBe('ad');
    expect(fillerLoops({ ...base, stage: 'ad' })).toBe(true);
    expect(fillerSrc({ stage: 'intro', introSrc: '/api/intro/video.mp4', adSrc: '/api/ad/landscape.mp4' })).toBe('/api/intro/video.mp4');
    expect(fillerSrc({ stage: 'ad', introSrc: '/api/intro/video.mp4', adSrc: '/api/ad/landscape.mp4' })).toBe('/api/ad/landscape.mp4');
  });
  it('film ready during the intro: the intro is not cut, the film follows at its end (no ad, no second intro)', () => {
    expect(fillerAction({ filler: true, phase: 'intro', filmReady: true, ended: false, tried: true, stage: 'intro' })).toBe('loop');
    expect(fillerLoops({ ...base, filmReady: true, stage: 'intro' })).toBe(false);
    expect(fillerOnEnded({ ...base, filmReady: true, stage: 'intro' })).toBe('film');
  });
  it('film ready during the ad: switch at once; failure or cancel stops it', () => {
    expect(fillerAction({ filler: true, phase: 'intro', filmReady: true, ended: false, tried: true, stage: 'ad' })).toBe('switch');
    expect(fillerAction({ filler: true, phase: 'intro', filmReady: false, ended: false, tried: true, stage: 'ad' })).toBe('loop');
    expect(fillerAction({ filler: true, phase: 'intro', filmReady: false, ended: true, tried: true, stage: 'ad' })).toBe('stop');
  });
  it('no ad (older server, not imported, failed to load): the intro loops as before', () => {
    expect(fillerLoops({ ...base, hasAd: false, stage: 'intro' })).toBe(true);
    expect(fillerSrc({ stage: 'ad', introSrc: '/i', adSrc: null })).toBe('/i');
    expect(fillerAction({ filler: true, phase: 'intro', filmReady: true, ended: false, tried: true })).toBe('switch');
  });
  it('library trailers and playable films: never the ad, intro then film', () => {
    expect(fillerLoops({ filler: false, filmReady: true, hasAd: true, stage: 'intro' })).toBe(false);
    expect(fillerOnEnded({ filler: false, filmReady: true, hasAd: true, stage: 'intro' })).toBe('film');
    const w = src('pages/Watch.tsx');
    expect(w).toContain('ad={filler ? ad : null}');
    expect(w).toContain('ad={null}');
    expect(src('components/WatchPlayer.tsx')).toContain('const adSrc = filler && introSrc && ad && !adFailed ? ad.src : null;');
  });
  it('9:16 films get the vertical render, else the 16:9 one', () => {
    const l = { src: '/api/ad/landscape.mp4', durationMs: 20000 };
    const p = { src: '/api/ad/portrait.mp4', durationMs: 20000 };
    expect(adFor({ landscape: l, portrait: p }, '9:16')).toBe(p);
    expect(adFor({ landscape: l, portrait: p }, '16:9')).toBe(l);
    expect(adFor({ landscape: l, portrait: null }, '9:16')).toBe(l);
    expect(adFor(null, '16:9')).toBeNull();
  });
  it('the Intro label is hidden while the ad plays', () => {
    expect(src('components/WatchPlayer.tsx')).toContain("stage === 'intro' || !adSrc ? <span className=\"wp-intro-label\">");
  });
});
