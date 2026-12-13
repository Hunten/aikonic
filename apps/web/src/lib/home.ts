import type { MessageKey } from './i18n/en';

/**
 * Template data (aikonic.html): invented concept titles on a wall of 40 tiles. Tile i shows title
 * (i + floor(i/8)*2) % n and its red glow sits at --x = 20 + i*37 % 65 percent, as the template's `tile()` loop.
 * Images are the template's posters (public/posters, AVIF; credit in the footer and README). Three template titles
 * and their posters were deleted at the owner's request (DECISIONS 2026-12-12, "al doilea trailer și curățenie" 1);
 * the remaining keys keep their numbers (`wall.3` uses `wall-4.avif`).
 */
export const WALL_ITEMS = [
  { key: 'wall.3', src: '/posters/wall-4.avif' },
  { key: 'wall.4', src: '/posters/wall-5.avif' },
  { key: 'wall.5', src: '/posters/wall-6.avif' },
  { key: 'wall.6', src: '/posters/wall-7.avif' },
  { key: 'wall.7', src: '/posters/wall-8.avif' },
  { key: 'wall.8', src: '/posters/wall-9.avif' },
  { key: 'wall.9', src: '/posters/wall-10.avif' },
] as const satisfies readonly { key: MessageKey; src: string }[];

export const WALL_TILES = 40;
/** Images after the first 16 tiles load lazily. */
export const WALL_EAGER = 16;

export type WallTile = { i: number; titleKey: MessageKey; x: string; src: string; eager: boolean };

export function wallLayout(): WallTile[] {
  return Array.from({ length: WALL_TILES }, (_, i) => {
    const k = (i + Math.floor(i / 8) * 2) % WALL_ITEMS.length;
    const item = WALL_ITEMS[k]!;
    return { i, titleKey: item.key, x: `${20 + ((i * 37) % 65)}%`, src: item.src, eager: i < WALL_EAGER };
  });
}
