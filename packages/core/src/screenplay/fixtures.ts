import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ScreenplaySchema, type Screenplay } from './schema';

export const FIXTURE_FILES = {
  60: 'one-minute.json',
  600: 'ten-minute.json',
} as const;

export function fixturePath(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

/** Mock screenplay used by the Phase 1 runner: 60 s -> one-minute.json, anything else -> ten-minute.json. */
export function loadFixtureScreenplay(targetSec: number): Screenplay {
  const name = targetSec <= 60 ? FIXTURE_FILES[60] : FIXTURE_FILES[600];
  return ScreenplaySchema.parse(JSON.parse(readFileSync(fixturePath(name), 'utf8')));
}
