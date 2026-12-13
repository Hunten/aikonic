import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { episodeCard, FEATURED_SLUG, moreToWatch, nowOnAikonic, type LibraryApiItem, type OwnEpisode } from '../src/lib/library';
import { autoplay, captionsOn, cleanCues, cuesKey, fillerAction, fillerFor, type Playable } from '../src/lib/player';

/**
 * Owner requirements after the first real film (2026-12-12): the intro as waiting filler with autoplay fallbacks
 * (item 2), captions in the player (item 3), card pictures and generated films in "Now on AIKONIC" (item 4).
 */
const WEB = join(__dirname, '..');
const src = (f: string) => readFileSync(join(WEB, 'src', f), 'utf8');

describe('intro as waiting filler', () => {
  it('only for a generated film that cannot play yet and is still being made (and an intro exists)', () => {
    expect(fillerFor({ canPlay: false, status: 'QUEUED', hasIntro: true })).toBe(true);
    expect(fillerFor({ canPlay: false, status: 'SCRIPTING', hasIntro: true })).toBe(true);
    expect(fillerFor({ canPlay: false, status: 'GENERATING', hasIntro: true })).toBe(true);
    expect(fillerFor({ canPlay: true, status: 'GENERATING', hasIntro: true })).toBe(false); // Play -> intro -> film
    expect(fillerFor({ canPlay: false, status: 'FAILED', hasIntro: true })).toBe(false);
    expect(fillerFor({ canPlay: false, status: 'GENERATING', hasIntro: false })).toBe(false);
  });

  it('start at once, loop while nothing is ready, switch once the film can play, stop on failure; never a second intro', () => {
    const f = { filler: true, filmReady: false, ended: false, tried: false };
    expect(fillerAction({ ...f, phase: 'idle' })).toBe('start');
    expect(fillerAction({ ...f, phase: 'intro', tried: true })).toBe('loop');
    expect(fillerAction({ ...f, phase: 'intro', tried: true, filmReady: true })).toBe('switch');
    expect(fillerAction({ ...f, phase: 'film', tried: true, filmReady: true })).toBe('none');
    // Autoplay fully refused (big Play) or the intro failed: the film starts when ready, without an intro.
    expect(fillerAction({ ...f, phase: 'idle', tried: true })).toBe('none');
    expect(fillerAction({ ...f, phase: 'idle', tried: true, filmReady: true })).toBe('switch');
    expect(fillerAction({ ...f, phase: 'intro', tried: true, ended: true })).toBe('stop');
    expect(fillerAction({ ...f, filler: false, phase: 'idle' })).toBe('none');
  });

  it('autoplay: with sound, else muted (Unmute button), else blocked (big Play)', async () => {
    const el = (allow: (muted: boolean) => boolean): Playable & { calls: boolean[] } => {
      const o = {
        muted: false,
        calls: [] as boolean[],
        play() {
          o.calls.push(o.muted);
          return allow(o.muted) ? Promise.resolve() : Promise.reject(new DOMException('NotAllowedError'));
        },
      };
      return o;
    };
    const a = el(() => true);
    expect(await autoplay(a)).toBe('sound');
    expect(a.calls).toEqual([false]);
    const b = el((m) => m);
    expect(await autoplay(b)).toBe('muted');
    expect(b.calls).toEqual([false, true]);
    expect(b.muted).toBe(true);
    const c = el(() => false);
    expect(await autoplay(c)).toBe('blocked');
    const d = el(() => true);
    expect(await autoplay(d, false)).toBe('muted'); // the viewer muted: stays muted
  });

  it('the player wires it: loop while waiting, muted fallback, Unmute, no stall switch while waiting', () => {
    const p = src('components/WatchPlayer.tsx');
    expect(p).toContain('loop={overlayLoops}'); // 2026-12-12 night item 12: intro once, then the ad loops (lib/player fillerLoops)
    expect(p).toContain("className=\"wp-unmute\"");
    expect(p).toMatch(/autoplay\(iv, true\)/);
    expect(p).toContain('(filler && !filmReady)) return;');
    expect(src('pages/Watch.tsx')).toContain('fillerFor(');
  });
});

describe('captions', () => {
  it('on by default; the viewer may turn them off (kept in this browser)', () => {
    expect(captionsOn(null)).toBe(true);
    expect(captionsOn('1')).toBe(true);
    expect(captionsOn('0')).toBe(false);
  });
  it('only well-formed cues are used; an older server (no captions) is no error', () => {
    expect(cleanCues(undefined)).toEqual([]);
    expect(cleanCues([{ startMs: 0, endMs: 1000, text: 'Da.' }, { startMs: 5, endMs: 1, text: 'x' }, { startMs: 0, endMs: 9, text: ' ' }, null, 'x'])).toEqual([{ startMs: 0, endMs: 1000, text: 'Da.' }]);
    expect(cuesKey([{ startMs: 0, endMs: 1000, text: 'Da.' }])).not.toBe(cuesKey([{ startMs: 0, endMs: 1000, text: 'Da, da.' }]));
  });
  it('rendered by the browser from our own text track (inline, fullscreen, iPhone native), with a CC toggle', () => {
    const p = src('components/WatchPlayer.tsx');
    expect(p).toContain("addTextTrack('captions'");
    expect(p).toContain('new VTTCue(');
    expect(p).toContain('aria-pressed={ccOn}');
    expect(p).toContain('enableWebVTT: false');
    expect(src('styles.css')).toContain('.wp-video::cue');
  });
  it('EN and RO texts exist', () => {
    for (const k of ['player.captions', 'player.unmute'] as const) {
      expect((en as Record<string, string>)[k]).toBeTruthy();
      expect((ro as Record<string, string>)[k]).toBeTruthy();
    }
  });
});

describe('card pictures and generated films in "Now on AIKONIC"', () => {
  const item = (slug: string): LibraryApiItem => ({
    slug,
    kind: 'trailer',
    texts: { en: { title: slug, meta: '', episode: '', synopsis: '' }, ro: { title: slug, meta: '', episode: '', synopsis: '' } },
    durationMs: 60_000,
    width: 1280,
    height: 720,
    hasPoster: true,
    hasBackdrop: true,
  });
  const ep = (id: string, status: string, playable: boolean, createdAt: string, card: string | null = `/api/media/${id}/card.avif?v=f1`): OwnEpisode => ({
    id,
    title: id,
    prompt: id,
    playable,
    createdAt,
    targetSec: 60,
    status,
    card,
  });

  it('Raionul de noapte, Let Us Out, then the newest generated (completed or playing), with their cards', () => {
    const r = nowOnAikonic({
      library: [item('let-us-out'), item(FEATURED_SLUG)],
      episodes: [
        ep('old', 'COMPLETED', true, '2026-12-10'),
        ep('new', 'COMPLETED', true, '2026-12-12'),
        ep('playing', 'GENERATING', true, '2026-12-11'),
        ep('waiting', 'GENERATING', false, '2026-12-12T23'),
        ep('failed', 'FAILED', true, '2026-12-12T22'),
      ],
      lang: 'ro',
    });
    expect(r.cards.map((c) => c.key)).toEqual([`l:${FEATURED_SLUG}`, 'l:let-us-out', 'e:new', 'e:playing', 'e:old']);
    expect(r.cards[2]).toMatchObject({ kind: 'own', image: '/api/media/new/card.avif?v=f1', href: '/watch/e/new' });
  });

  it('cards in More to watch; only our own card URLs are used', () => {
    const rows = moreToWatch({ library: [], episodes: [ep('a', 'COMPLETED', true, '2026-12-12')], current: null, lang: 'en' });
    expect(rows[0]).toMatchObject({ kind: 'own', image: '/api/media/a/card.avif?v=f1' });
    expect(episodeCard({ card: 'https://evil.example/x.avif' })).toBeNull();
    expect(episodeCard({})).toBeNull();
  });

  it('My episodes shows the card on the tile front; the watch list uses it too', () => {
    expect(src('pages/Lobby.tsx')).toMatch(/card \? <img className="f-img" src=\{card\}/);
    expect(src('pages/Watch.tsx')).toContain('image: r.image');
  });
});
