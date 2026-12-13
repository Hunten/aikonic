import type { MessageKey } from './i18n/en';
import type { Lang } from './i18n/langs';

/**
 * "More to watch" (PLAN-WATCH W4/W6): the owner's library items (trailer first), then the viewer's own playable
 * episodes (newest first, at most 12), then the six concept titles of the template. Concepts are ideas, not films:
 * no link, no runtime, a "Coming soon" chip.
 */

export type LibraryTexts = { title: string; meta: string; episode: string; synopsis: string };
export type LibraryApiItem = {
  slug: string;
  kind: 'trailer' | 'film';
  texts: Record<Lang, LibraryTexts>;
  durationMs: number;
  width: number;
  height: number;
  hasPoster: boolean;
  hasBackdrop: boolean;
};

export type Concept = { slug: string; title: MessageKey; genre: MessageKey; image: string };

/** Template order (aikonic-watch-2.html "More to watch"); genre only, the template's runtimes are dropped. */
export const CONCEPTS: Concept[] = [
  { slug: 'salt-and-thunder', title: 'concept.salt-and-thunder', genre: 'cgenre.adventure', image: '/posters/concept-salt-and-thunder.avif' },
  { slug: 'second-hand-love', title: 'concept.second-hand-love', genre: 'cgenre.romcom', image: '/posters/concept-second-hand-love.avif' },
  { slug: 'orbit-of-silence', title: 'concept.orbit-of-silence', genre: 'cgenre.scifi', image: '/posters/concept-orbit-of-silence.avif' },
  { slug: 'the-last-alibi', title: 'concept.the-last-alibi', genre: 'cgenre.crime', image: '/posters/concept-the-last-alibi.avif' },
  { slug: 'paper-dragon', title: 'concept.paper-dragon', genre: 'cgenre.animation', image: '/posters/concept-paper-dragon.avif' },
  { slug: 'before-the-harvest', title: 'concept.before-the-harvest', genre: 'cgenre.drama', image: '/posters/concept-before-the-harvest.avif' },
];

export const MAX_OWN = 12;

export type OwnEpisode = { id: string; title: string | null; prompt: string; playable: boolean; createdAt: string; targetSec: number; status?: string; card?: string | null };

/** A card URL only when it is one of ours (an older server sends none). */
export const episodeCard = (e: Pick<OwnEpisode, 'card'>): string | null => (typeof e.card === 'string' && e.card.startsWith('/api/media/') ? e.card : null);

export type Current = { kind: 'library'; slug: string } | { kind: 'own'; id: string } | null;

export type Row =
  | { kind: 'library'; key: string; title: string; sub: string; image: string | null; href: string; current: boolean; durationMs: number }
  | { kind: 'own'; key: string; title: string; image: string | null; href: string; current: boolean; targetSec: number }
  | { kind: 'concept'; key: string; titleKey: MessageKey; genreKey: MessageKey; image: string; href: null; current: false };

export const libraryHref = (slug: string) => `/watch/l/${slug}`;
export const ownHref = (id: string) => `/watch/e/${id}`;
export const libraryFileUrl = (slug: string, file: 'video.mp4' | 'poster.avif' | 'backdrop.avif') => `/api/library/${slug}/${file}`;

export function moreToWatch(o: { library: LibraryApiItem[]; episodes: OwnEpisode[]; current: Current; lang: Lang }): Row[] {
  const lib = libraryShelf(o.library);
  const own = o.episodes
    .filter((e) => e.playable)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_OWN);
  return [
    ...lib.map((i): Row => ({
      kind: 'library',
      key: `l:${i.slug}`,
      title: i.texts[o.lang].title,
      sub: i.texts[o.lang].episode,
      image: i.hasPoster ? libraryFileUrl(i.slug, 'poster.avif') : null,
      href: libraryHref(i.slug),
      current: o.current?.kind === 'library' && o.current.slug === i.slug,
      durationMs: i.durationMs,
    })),
    ...own.map((e): Row => ({
      kind: 'own',
      key: `e:${e.id}`,
      title: e.title ?? e.prompt.slice(0, 60),
      image: episodeCard(e),
      href: ownHref(e.id),
      current: o.current?.kind === 'own' && o.current.id === e.id,
      targetSec: e.targetSec,
    })),
    ...CONCEPTS.map((c): Row => ({ kind: 'concept', key: `c:${c.slug}`, titleKey: c.title, genreKey: c.genre, image: c.image, href: null, current: false })),
  ];
}

/** The AIKONIC intro, played before every film (null: none imported, or an older server). */
export type IntroInfo = { src: string; durationMs: number };

/** The "YOUR AD HERE" waiting loop, per orientation (null: not imported, or an older server). */
export type AdInfo = { landscape: IntroInfo | null; portrait: IntroInfo | null };

const ownSrc = (v: unknown): IntroInfo | null => {
  const o = v as IntroInfo | null | undefined;
  return o && typeof o.src === 'string' && o.src.startsWith('/api/') && !o.src.startsWith('//') ? { src: o.src, durationMs: Number(o.durationMs) || 0 } : null;
};

/** The ad clip for a film's format: the vertical render for 9:16 when there is one, else the 16:9 one (letterboxed). */
export function adFor(ad: AdInfo | null, aspect: '16:9' | '9:16'): IntroInfo | null {
  if (!ad) return null;
  return aspect === '9:16' ? (ad.portrait ?? ad.landscape) : (ad.landscape ?? ad.portrait);
}

/** `/api/library` items + intro + ad; empty when the server is older (404) or the call fails: pages never break on it. */
export async function fetchLibraryAll(): Promise<{ items: LibraryApiItem[]; intro: IntroInfo | null; ad: AdInfo | null }> {
  try {
    const res = await fetch('/api/library', { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (!res.ok) return { items: [], intro: null, ad: null };
    const data = (await res.json()) as { items?: LibraryApiItem[]; intro?: unknown; ad?: { landscape?: unknown; portrait?: unknown } | null };
    const intro = ownSrc(data.intro);
    const ad = data.ad && typeof data.ad === 'object' ? { landscape: ownSrc(data.ad.landscape), portrait: ownSrc(data.ad.portrait) } : null;
    return { items: Array.isArray(data.items) ? data.items : [], intro, ad: ad && (ad.landscape || ad.portrait) ? ad : null };
  } catch {
    return { items: [], intro: null, ad: null };
  }
}

export async function fetchLibrary(): Promise<LibraryApiItem[]> {
  return (await fetchLibraryAll()).items;
}

/**
 * Library shelf order (owner requirements 2026-12-12): the Vlad film first, "Let Us Out" right after it, then other
 * trailers, then films (each group by slug).
 */
export const FEATURED_SLUG = 'raionul-de-noapte';
export const SHELF_FIRST = [FEATURED_SLUG, 'let-us-out'] as const;
export function libraryShelf(items: LibraryApiItem[]): LibraryApiItem[] {
  const rank = (i: LibraryApiItem) => {
    const pinned = (SHELF_FIRST as readonly string[]).indexOf(i.slug);
    return pinned >= 0 ? pinned : SHELF_FIRST.length + (i.kind === 'trailer' ? 0 : 1);
  };
  return [...items].sort((a, b) => rank(a) - rank(b) || a.slug.localeCompare(b.slug));
}

/** Home "Now on AIKONIC" card: a real film (library item or the viewer's playable episode) or, only as a fallback, a concept. */
export type NowCard =
  | { kind: 'library' | 'own'; key: string; title: string; href: string; image: string | null; tag: MessageKey }
  | { kind: 'concept'; key: string; titleKey: MessageKey; genreKey: MessageKey; image: string };

/**
 * Home section (DECISIONS 2026-12-12 "al doilea trailer și curățenie" 1, extended after the first real film): the library
 * films first (Raionul de noapte, Let Us Out), then the generated films every signed-in visitor may watch: completed ones
 * and ones that are playing while they are still being made, newest first (at most MAX_NOW_OWN), each with its card
 * picture. Nothing at all -> the "Coming soon" concepts, under their own heading (`soon`).
 */
export const MAX_NOW_OWN = 6;
export function nowOnAikonic(o: { library: LibraryApiItem[]; episodes: OwnEpisode[]; lang: Lang }): { soon: boolean; cards: NowCard[] } {
  const lib = libraryShelf(o.library).map(
    (i): NowCard => ({
      kind: 'library',
      key: `l:${i.slug}`,
      title: i.texts[o.lang].title,
      href: libraryHref(i.slug),
      image: i.hasPoster ? libraryFileUrl(i.slug, 'poster.avif') : null,
      tag: i.kind === 'trailer' ? 'more.trailer' : 'lobby.film',
    }),
  );
  const own = o.episodes
    .filter((e) => e.status === 'COMPLETED' || (e.playable && e.status !== 'FAILED' && e.status !== 'CANCELLED'))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_NOW_OWN)
    .map((e): NowCard => ({ kind: 'own', key: `e:${e.id}`, title: e.title ?? e.prompt.slice(0, 60), href: ownHref(e.id), image: episodeCard(e), tag: 'more.own' }));
  if (lib.length + own.length > 0) return { soon: false, cards: [...lib, ...own] };
  return {
    soon: true,
    cards: CONCEPTS.slice(0, 3).map((c): NowCard => ({ kind: 'concept', key: `c:${c.slug}`, titleKey: c.title, genreKey: c.genre, image: c.image })),
  };
}
