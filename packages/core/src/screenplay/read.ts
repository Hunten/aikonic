import { readFileSync } from 'node:fs';
import { ScreenplaySchema, type Screenplay } from './schema';

export type ScreenplayReadCode = 'screenplay_missing' | 'screenplay_not_json' | 'screenplay_invalid';

/**
 * Reads and validates a screenplay file. Never substitutes anything: failures return a code (translated by the UI)
 * and an English detail.
 */
export function readScreenplayFile(
  path: string,
): { ok: true; screenplay: Screenplay } | { ok: false; code: ScreenplayReadCode; error: string } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, code: 'screenplay_missing', error: 'The screenplay step produced no file.' };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'screenplay_not_json', error: 'The screenplay is not valid JSON.' };
  }
  const parsed = ScreenplaySchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'screenplay'}: ${i.message}`)
      .join('; ');
    return { ok: false, code: 'screenplay_invalid', error: `The screenplay does not match the required format: ${issues}` };
  }
  return { ok: true, screenplay: parsed.data };
}
