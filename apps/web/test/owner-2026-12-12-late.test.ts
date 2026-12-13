import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { FEATURED_SLUG, libraryShelf, moreToWatch, nowOnAikonic, type LibraryApiItem, type OwnEpisode } from '../src/lib/library';

/** Owner requirements 2026-12-12 late evening: three template titles deleted, "Now on AIKONIC", second trailer order. */
const WEB = fileURLToPath(new URL('../', import.meta.url));
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}
const TEXTS = { title: 'T', meta: 'M', episode: '', synopsis: 'S' };
const item = (slug: string, kind: 'trailer' | 'film', hasPoster = true): LibraryApiItem => ({
  slug,
  kind,
  texts: { en: { ...TEXTS, title: `${slug} en` }, ro: { ...TEXTS, title: `${slug} ro` } },
  durationMs: 60000,
  width: 1280,
  height: 720,
  hasPoster,
  hasBackdrop: true,
});
const ep = (id: string, playable: boolean, createdAt: string): OwnEpisode => ({ id, title: `ep ${id}`, prompt: 'p', playable, createdAt, targetSec: 60 });

// The three deleted titles and their template quotes/ideas, EN and RO (and the poster file names).
const DELETED = /Nine Lives|One Deadline|Missed the Launch|Last Espresso|Nouă vieți|pierdut lansarea|Ultimul espresso|espressor|featured-[123]|wall-[123]\.avif/i;

describe('three template titles deleted', () => {
  it('no trace in the i18n texts or anywhere in apps/web/src, public or index.html', () => {
    for (const dict of [en, ro] as Record<string, string>[]) for (const [k, v] of Object.entries(dict)) expect(`${k}: ${v}`).not.toMatch(DELETED);
    for (const f of [...files(join(WEB, 'src')), ...files(join(WEB, 'public')), join(WEB, 'index.html')]) {
      if (/\.(avif|woff2|png|jpe?g|mp4)$/.test(f)) continue;
      expect(readFileSync(f, 'utf8'), f).not.toMatch(DELETED);
    }
    expect(files(join(WEB, 'public')).filter((f) => /featured-|\/wall-[123]\.avif$/.test(f))).toEqual([]);
  });
});

describe('Now on AIKONIC (home)', () => {
  it('lists the real library films as 2:3 poster links, Raionul first and Let Us Out right after', () => {
    const r = nowOnAikonic({ library: [item('zz-film', 'film'), item('let-us-out', 'trailer'), item('a-trailer', 'trailer'), item(FEATURED_SLUG, 'trailer')], episodes: [], lang: 'ro' });
    expect(r.soon).toBe(false);
    expect(r.cards.map((c) => c.key)).toEqual([`l:${FEATURED_SLUG}`, 'l:let-us-out', 'l:a-trailer', 'l:zz-film']);
    expect(r.cards[1]).toMatchObject({ kind: 'library', title: 'let-us-out ro', href: '/watch/l/let-us-out', image: '/api/library/let-us-out/poster.avif', tag: 'more.trailer' });
    expect(r.cards[3]).toMatchObject({ tag: 'lobby.film' });
  });

  it('never empty: no library -> playable own episodes; nothing at all -> concepts under the "coming soon" heading', () => {
    const own = nowOnAikonic({ library: [], episodes: [ep('a', true, '2026-12-01'), ep('b', false, '2026-12-03'), ep('c', true, '2026-12-02')], lang: 'en' });
    expect(own.soon).toBe(false);
    expect(own.cards.map((c) => c.key)).toEqual(['e:c', 'e:a']);
    const none = nowOnAikonic({ library: [], episodes: [ep('b', false, '2026-12-03')], lang: 'en' });
    expect(none.soon).toBe(true);
    expect(none.cards.length).toBeGreaterThan(0);
    expect(none.cards.every((c) => c.kind === 'concept')).toBe(true);
    expect(en['home.lastTitle']).toBe('Now on AIKONIC');
    expect(ro['home.lastTitle']).toBe('Acum pe AIKONIC');
    expect(en['home.soonTitle']).toBeTruthy();
    expect(ro['home.soonTitle']).toBeTruthy();
  });

  it('Home renders the cards as links (no idea-filling poster buttons left)', () => {
    const home = readFileSync(join(WEB, 'src/pages/Home.tsx'), 'utf8');
    expect(home).toContain('nowOnAikonic(');
    expect(home).toMatch(/<Link to=\{c\.href\} className="po">/);
    expect(home).not.toMatch(/FEATURED|posterTry|setIdea\(t\(/);
  });
});

describe('shelf order with the second trailer', () => {
  it('More to watch and the lobby shelf: Raionul de noapte, then Let Us Out, then the rest; concepts stay', () => {
    const lib = [item('b-trailer', 'trailer'), item('let-us-out', 'trailer'), item('0-film', 'film'), item(FEATURED_SLUG, 'trailer')];
    expect(libraryShelf(lib).map((i) => i.slug)).toEqual([FEATURED_SLUG, 'let-us-out', 'b-trailer', '0-film']);
    const rows = moreToWatch({ library: lib, episodes: [], current: null, lang: 'en' });
    expect(rows.slice(0, 2).map((r) => r.key)).toEqual([`l:${FEATURED_SLUG}`, 'l:let-us-out']);
    expect(rows.filter((r) => r.kind === 'concept')).toHaveLength(6);
  });
});
