import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { CONCEPTS, MAX_OWN, moreToWatch, type LibraryApiItem, type OwnEpisode } from '../src/lib/library';

/** PLAN-WATCH W4/W6: More to watch order, concepts are not links, concept files exist, no runtimes. */
const PUB = fileURLToPath(new URL('../public', import.meta.url));
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const texts = { title: 'Raionul de noapte', meta: 'Trailer', episode: 'Episode 1', synopsis: 's' };
const trailer: LibraryApiItem = { slug: 'raionul-de-noapte', kind: 'trailer', texts: { en: texts, ro: { ...texts, episode: 'Episodul 1' } }, durationMs: 60_000, width: 1280, height: 720, hasPoster: true, hasBackdrop: true };
const film: LibraryApiItem = { ...trailer, slug: 'a-film', kind: 'film', hasPoster: false };
const ep = (i: number, playable = true): OwnEpisode => ({ id: `id-${i}`, title: i % 2 ? `Ep ${i}` : null, prompt: `Prompt ${i}`, playable, createdAt: `2026-12-${String(i).padStart(2, '0')}T00:00:00Z`, targetSec: 60 });

describe('More to watch', () => {
  it('order: library (trailer first), own playable newest first (max 12), then the 6 concepts in template order', () => {
    const episodes = [...Array.from({ length: 15 }, (_, i) => ep(i + 1)), ep(20, false)];
    const rows = moreToWatch({ library: [film, trailer], episodes, current: null, lang: 'en' });
    expect(rows.map((r) => r.key).slice(0, 2)).toEqual(['l:raionul-de-noapte', 'l:a-film']);
    const own = rows.filter((r) => r.kind === 'own');
    expect(own).toHaveLength(MAX_OWN);
    expect(own[0]!.key).toBe('e:id-15');
    expect(own.some((r) => r.key === 'e:id-20')).toBe(false); // not playable
    expect(rows.slice(-6).map((r) => r.key)).toEqual(CONCEPTS.map((c) => `c:${c.slug}`));
    expect(CONCEPTS.map((c) => en[c.title])).toEqual(['Salt and Thunder', 'Second Hand Love', 'Orbit of Silence', 'The Last Alibi', 'Paper Dragon', 'Before the Harvest']);
    expect(rows[0]).toMatchObject({ href: '/watch/l/raionul-de-noapte', image: '/api/library/raionul-de-noapte/poster.avif' });
    expect(rows[1]).toMatchObject({ image: null });
    expect(own[1]).toMatchObject({ title: 'Prompt 14', href: '/watch/e/id-14' });
    expect(moreToWatch({ library: [trailer], episodes: [], current: null, lang: 'ro' })[0]).toMatchObject({ sub: 'Episodul 1' });
  });

  it('current item stays in place, flagged', () => {
    const rows = moreToWatch({ library: [trailer], episodes: [ep(1), ep(2)], current: { kind: 'own', id: 'id-1' }, lang: 'en' });
    expect(rows.map((r) => r.key).slice(0, 3)).toEqual(['l:raionul-de-noapte', 'e:id-2', 'e:id-1']);
    expect(rows.filter((r) => r.current).map((r) => r.key)).toEqual(['e:id-1']);
    const lib = moreToWatch({ library: [trailer], episodes: [], current: { kind: 'library', slug: 'raionul-de-noapte' }, lang: 'en' });
    expect(lib[0]!.current).toBe(true);
  });

  it('empty library: the row starts with own episodes; nothing at all -> only concepts', () => {
    expect(moreToWatch({ library: [], episodes: [ep(3)], current: null, lang: 'en' })[0]!.key).toBe('e:id-3');
    expect(moreToWatch({ library: [], episodes: [], current: null, lang: 'en' })).toHaveLength(6);
  });

  it('concepts have no href; every concept file exists (400x596 AVIF, <= 45 KB); no runtime string in concept data', () => {
    for (const r of moreToWatch({ library: [], episodes: [], current: null, lang: 'en' })) expect(r.href).toBeNull();
    for (const c of CONCEPTS) {
      const size = statSync(join(PUB, c.image)).size;
      expect(size, c.image).toBeGreaterThan(1000);
      expect(size, c.image).toBeLessThanOrEqual(45 * 1024);
      for (const d of [en, ro]) {
        expect(d[c.title]).not.toMatch(/\d+h|\d+\s?min|\d+m\b/);
        expect(d[c.genre]).not.toMatch(/\d/);
      }
      expect(ro[c.title]).toBe(en[c.title]); // concept titles stay in English
    }
  });

  it('MoreToWatch: concept cards are plain li (no link, button or tabIndex)', () => {
    const src = readFileSync(join(SRC, 'components', 'MoreToWatch.tsx'), 'utf8');
    const concept = src.slice(src.indexOf('function ConceptCard'), src.indexOf('/* end ConceptCard */'));
    expect(concept.length).toBeGreaterThan(50);
    expect(concept).not.toMatch(/<a\b|<Link\b|<button\b|tabIndex|onClick/);
    expect(concept).toMatch(/more\.soon/);
  });
});
