import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * Library items (PLAN-WATCH W1): playable films that are not episodes of this app, e.g. the owner's own trailer.
 * Each lives in `data/library/<slug>/` as `manifest.json` + `video.mp4` (+ optional `poster.avif`, `backdrop.avif`),
 * written by `pnpm library:import`. Only items with a valid manifest whose slug equals the folder name and a regular
 * (not symlinked) `video.mp4` are listed. Nothing here writes.
 */

export const LIBRARY_DIR = 'library';
export const SLUG_RE = /^[a-z0-9-]{1,64}$/;
/**
 * The AIKONIC intro (DECISIONS "viteză" 2): plays before every film in the watch player. Its folder name is outside
 * SLUG_RE on purpose, so `listLibrary` and the `/api/library/:slug/:file` route never see it; it is served only by
 * `/api/intro/video.mp4` (site session).
 */
export const INTRO_SLUG = '_intro';
/**
 * The "YOUR AD HERE" waiting loop (DECISIONS 2026-12-12 night, item 12), hidden like the intro: `_ad` (1280x720) and
 * `_ad_v` (720x1280, for 9:16 films). Served only by `/api/ad/:variant.mp4` (site session).
 */
export const AD_SLUGS = { landscape: '_ad', portrait: '_ad_v' } as const;
export type AdVariant = keyof typeof AD_SLUGS;
/** Hidden items: folder name -> the only kind it may hold. */
export const HIDDEN_SLUGS: Record<string, 'intro' | 'ad'> = { [INTRO_SLUG]: 'intro', [AD_SLUGS.landscape]: 'ad', [AD_SLUGS.portrait]: 'ad' };
/** The only files the library route serves, with their content types. */
export const LIBRARY_FILES = {
  'video.mp4': 'video/mp4',
  'poster.avif': 'image/avif',
  'backdrop.avif': 'image/avif',
} as const;
export type LibraryFile = keyof typeof LIBRARY_FILES;

const Texts = z.object({
  title: z.string().min(1).max(200),
  meta: z.string().max(300),
  episode: z.string().max(200),
  synopsis: z.string().max(2000),
});

export const ManifestSchema = z.object({
  version: z.literal(1),
  slug: z.union([z.string().regex(SLUG_RE), z.literal(INTRO_SLUG), z.literal(AD_SLUGS.landscape), z.literal(AD_SLUGS.portrait)]),
  kind: z.enum(['trailer', 'film', 'intro', 'ad']),
  durationMs: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  importedAt: z.string(),
  texts: z.object({ en: Texts, ro: Texts }),
});
export type LibraryManifest = z.infer<typeof ManifestSchema>;

export type LibraryItem = LibraryManifest & { dir: string; hasPoster: boolean; hasBackdrop: boolean };

export function libraryRoot(dataDir: string): string {
  return join(resolve(dataDir), LIBRARY_DIR);
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Valid items, sorted by slug. A missing `data/library` gives an empty list, never an error. */
export function listLibrary(dataDir: string): LibraryItem[] {
  const root = libraryRoot(dataDir);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const items: LibraryItem[] = [];
  for (const name of names.sort()) {
    if (!SLUG_RE.test(name)) continue;
    const dir = join(root, name);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const manifestPath = join(dir, 'manifest.json');
    if (!isRegularFile(manifestPath)) continue;
    let parsed;
    try {
      parsed = ManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    } catch {
      continue;
    }
    if (!parsed.success || parsed.data.slug !== name || parsed.data.kind === 'intro' || parsed.data.kind === 'ad') continue;
    if (!isRegularFile(join(dir, 'video.mp4'))) continue;
    items.push({
      ...parsed.data,
      dir,
      hasPoster: isRegularFile(join(dir, 'poster.avif')),
      hasBackdrop: isRegularFile(join(dir, 'backdrop.avif')),
    });
  }
  return items;
}

export type IntroItem = { path: string; durationMs: number; size: number; width: number; height: number };

/** A hidden item (intro or ad), when its folder holds a manifest of the right kind and a regular `video.mp4`. */
function getHidden(dataDir: string, slug: string): IntroItem | null {
  const kind = HIDDEN_SLUGS[slug];
  if (!kind) return null;
  const dir = join(libraryRoot(dataDir), slug);
  try {
    if (!lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const manifestPath = join(dir, 'manifest.json');
  const video = join(dir, 'video.mp4');
  if (!isRegularFile(manifestPath) || !isRegularFile(video)) return null;
  try {
    const m = ManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (!m.success || m.data.slug !== slug || m.data.kind !== kind) return null;
    return { path: video, durationMs: m.data.durationMs, size: lstatSync(video).size, width: m.data.width, height: m.data.height };
  } catch {
    return null;
  }
}

/** The intro, when `library/_intro/` holds a valid intro manifest and a regular (not symlinked) `video.mp4`. */
export function getIntro(dataDir: string): IntroItem | null {
  return getHidden(dataDir, INTRO_SLUG);
}

/** The "YOUR AD HERE" loop in one orientation. */
export function getAd(dataDir: string, variant: AdVariant): IntroItem | null {
  return getHidden(dataDir, AD_SLUGS[variant]);
}
