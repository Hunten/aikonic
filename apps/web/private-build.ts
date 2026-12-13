import { existsSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/**
 * Files only a signed-in visitor may download (REVIEW-PAGES item 2: the owner wants /monetising for logged-in users
 * only, and its text lives in its JS chunk). They are built under `private/` and then moved next to the public build
 * (`dist-private/`), so the public static root never contains them; the server serves `/private/*` from there to a
 * valid site session only. URLs stay `/private/<name>-<hash>.<ext>`, so a rebuild changes the names as usual.
 */
export const PRIVATE_DIR = 'private';

/** Modules whose code (and text) must not end up in a public chunk. */
const PRIVATE_MODULES = [/\/src\/pages\/Monetising\.tsx$/, /\/src\/lib\/i18n\/mon\.(en|ro)\.ts$/, /\/src\/lib\/monetising\.ts$/];

/** Assets imported from `src/private-assets/` (the Monetising photos and the banner hero). */
const PRIVATE_ASSET = /\/src\/private-assets\//;

const norm = (p: string) => p.replaceAll('\\', '/');

export function isPrivateChunk(moduleIds: readonly string[]): boolean {
  return moduleIds.some((id) => PRIVATE_MODULES.some((re) => re.test(norm(id).split('?')[0]!)));
}

export function isPrivateAsset(originalFileNames: readonly string[]): boolean {
  return originalFileNames.some((f) => PRIVATE_ASSET.test(`/${norm(f)}`));
}

export function chunkFileName(chunk: { moduleIds: readonly string[] }): string {
  return isPrivateChunk(chunk.moduleIds) ? `${PRIVATE_DIR}/[name]-[hash].js` : 'assets/[name]-[hash].js';
}

export function assetFileName(asset: { originalFileNames?: readonly string[] }): string {
  return isPrivateAsset(asset.originalFileNames ?? []) ? `${PRIVATE_DIR}/[name]-[hash][extname]` : 'assets/[name]-[hash][extname]';
}

/** `<outDir>-private`: the folder the server serves at `/private/` (sibling of the public build). */
export function privateOutDir(outDir: string): string {
  return `${resolve(outDir)}-private`;
}

/** After writing, move `<outDir>/private` to `<outDir>-private` (old files there are removed first). */
export function movePrivateOutput(): Plugin {
  let outDir = 'dist';
  return {
    name: 'serial-private-output',
    apply: 'build',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      const from = resolve(outDir, PRIVATE_DIR);
      const to = privateOutDir(outDir);
      rmSync(to, { recursive: true, force: true });
      if (existsSync(from)) renameSync(from, to);
    },
  };
}
