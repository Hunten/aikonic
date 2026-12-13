import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generationOpen } from '../src/lib/api';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { FEATURED_SLUG, libraryShelf, moreToWatch, type LibraryApiItem } from '../src/lib/library';
import { INTRO_STALL_MS, introDone, introOnPlay } from '../src/lib/player';

/** Owner requirements 2026-12-12 (after go-live): intro, no production page for visitors, lobby, generation switch. */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const read = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
}
const TEXTS = { title: 'T', meta: 'M', episode: 'E', synopsis: 'S' };
const item = (slug: string, kind: 'trailer' | 'film'): LibraryApiItem => ({ slug, kind, texts: { en: TEXTS, ro: TEXTS }, durationMs: 1000, width: 1280, height: 720, hasPoster: true, hasBackdrop: true });

describe('intro phase', () => {
  it('Play with an intro starts the intro; without one the film; the intro end hands over to the film once', () => {
    expect(introOnPlay('idle', true)).toEqual({ phase: 'intro', playIntro: true });
    expect(introOnPlay('idle', false)).toEqual({ phase: 'film', playIntro: false });
    expect(introOnPlay('intro', true)).toEqual({ phase: 'intro', playIntro: true }); // resume after a pause
    expect(introOnPlay('film', true)).toEqual({ phase: 'film', playIntro: false }); // replay: no second intro
    expect(introDone('intro')).toBe('film');
    expect(introDone('idle')).toBe('idle'); // an early error event before Play changes nothing
    expect(introDone('film')).toBe('film');
    expect(INTRO_STALL_MS).toBeGreaterThan(2000);
  });

  it('the player wires the intro: second video, film unlocked in the click, events guarded, seek/skip held, label EN/RO', () => {
    const p = read('components', 'WatchPlayer.tsx');
    expect(p).toMatch(/ref=\{introEl\}/);
    expect(p).toMatch(/onEnded=\{onOverlayEnded\}/); // ends -> the ad (filler) or finishIntro
    expect(p).toMatch(/v\.preload = 'auto';\s*const p = v\.play\(\);\s*v\.pause\(\);/);
    expect(p).toMatch(/if \(!v \|\| phaseRef\.current === 'intro'\) return;\s*const to = clampSeek/);
    expect(p).toMatch(/if \(!v \|\| phaseRef\.current === 'intro'\) return;\s*const to = skipTarget/);
    expect(p).toContain("t('watch.intro')");
    expect(en['watch.intro']).toBe('Intro');
    expect(ro['watch.intro']).toBe('Introducere');
    const w = read('pages', 'Watch.tsx');
    expect(w.match(/intro=\{intro\}/g)?.length).toBe(5); // Stage -> player, both pages -> Stage, page -> both
  });
});

describe('production page is admin-only', () => {
  it('no user-facing page links to /episodes/:id; the route is lazy and behind RequireAdmin', () => {
    const user = files(SRC).filter((f) => !f.endsWith(join('pages', 'Admin.tsx')) && !f.endsWith(join('pages', 'Episode.tsx')));
    for (const f of user) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(code, f).not.toMatch(/to=\{?[`'"]\/episodes\/|navigate\(\s*[`'"]\/episodes\//);
    }
    expect(Object.keys(en)).not.toContain('watch.details');
    expect(Object.keys(en)).not.toContain('lobby.openEpisode');
    const main = read('main.tsx');
    expect(main).not.toMatch(/^import .*pages\/Episode/m);
    expect(main).toMatch(/lazy\(\(\) => import\('\.\/pages\/Episode'\)/);
    expect(main).toMatch(/<Route element=\{<RequireAdmin \/>\}>\s*<Route element=\{<Layout \/>\}>\s*<Route path="episodes\/:id"/);
    expect(main.match(/path="episodes\/:id"/g)?.length).toBe(1);
    expect(main).toMatch(/api\('GET', '\/admin\/auth\/me'\)/);
    // The production page reads only the admin API.
    const ep = read('pages', 'Episode.tsx');
    expect(ep).not.toMatch(/api(<[^>]+>)?\('(GET|POST|DELETE)', `\/(episodes|shots)\//);
    expect(ep).not.toMatch(/act\(`\/(episodes|shots)\//);
  });
});

describe('My episodes', () => {
  it('no Queue section or strings; the library shows the Vlad film first', () => {
    const lobby = read('pages', 'Lobby.tsx');
    expect(lobby).not.toMatch(/lobby\.queue|queue-title|tiles-queue/);
    for (const dict of [en, ro] as Record<string, string>[]) {
      expect(Object.keys(dict).filter((k) => k.startsWith('lobby.queue'))).toEqual([]);
      for (const [k, v] of Object.entries(dict)) if (k.startsWith('lobby.')) expect(v, k).not.toMatch(/queue|coad[aăe]/i);
    }
    expect(lobby).toContain('<LibraryCard');
    const shelf = libraryShelf([item('a-film', 'film'), item('b-trailer', 'trailer'), item(FEATURED_SLUG, 'trailer'), item('0-early', 'film')]);
    expect(shelf.map((i) => i.slug)).toEqual([FEATURED_SLUG, 'b-trailer', '0-early', 'a-film']);
    expect(moreToWatch({ library: [item('aaa', 'trailer'), item(FEATURED_SLUG, 'trailer')], episodes: [], current: null, lang: 'en' })[0]!.key).toBe(`l:${FEATURED_SLUG}`);
  });
});

describe('generation switch (UI)', () => {
  it('owner correction: generation stays on; no "opens soon" notice; only an explicit false stops it', () => {
    expect(generationOpen({ generationEnabled: true })).toBe(true);
    for (const x of [{}, null, undefined]) expect(generationOpen(x)).toBe(true);
    expect(generationOpen({ generationEnabled: false })).toBe(false);
    for (const dict of [en, ro] as Record<string, string>[]) {
      expect(dict['gen.closed']).toBeUndefined();
      for (const v of Object.values(dict)) expect(v).not.toMatch(/open soon|se deschid în curând/i);
    }
    expect(en['error.generation_disabled']).toBeTruthy();
    expect(ro['error.generation_disabled']).toBeTruthy();
    const home = read('pages', 'Home.tsx');
    expect(home).not.toContain('gen.closed');
    expect(home).toMatch(/<button className="btn" type="submit">/);
    const wiz = read('pages', 'Wizard.tsx');
    expect(wiz).not.toContain('gen.closed');
    expect(wiz).not.toContain('genOpen');
  });

  it('no trace of the two deleted episodes in the UI texts', () => {
    for (const dict of [en, ro] as Record<string, string>[]) {
      for (const v of Object.values(dict)) expect(v).not.toMatch(/Etajul Secretelor|Ultimul tramvai|last tram|tramvai/i);
    }
  });
});
