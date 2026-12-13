import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function episodeDir(dataDir: string, episodeId: string): string {
  if (!UUID.test(episodeId)) throw new Error(`invalid episode id ${episodeId}`);
  return join(resolve(dataDir), 'episodes', episodeId);
}

/** Write to `<path>.tmp` then rename (CLAUDE.md convention). */
export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function removeEpisodeDir(dataDir: string, episodeId: string): void {
  rmSync(episodeDir(dataDir, episodeId), { recursive: true, force: true });
}
