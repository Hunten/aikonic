import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Genre craft notes (DECISIONS 2026-12-12 "trailere de 60 s" item 4): technique only, in our own words, distilled from
 * the owner's screenplay collection into `docs/craft/<genre>.md` and bundled here as data (`craft-notes/*.md`). They
 * never contain text, characters or plots of the studied films. The trailer prompt gets one or two of them.
 */
export const CRAFT_NOTES_DIR = fileURLToPath(new URL('./craft-notes/', import.meta.url));

/** Longest note text put into a prompt (characters); longer notes are cut at a paragraph. */
export const MAX_NOTE_CHARS = 6000;

export type CraftNote = { key: string; text: string };

/** Wizard genre id -> note file names that fit it, best first. */
const GENRE_FILES: Record<string, string[]> = {
  'sci-fi': ['sci-fi', 'scifi', 'science-fiction'],
  thriller: ['thriller', 'mystery', 'crime', 'action'],
  comedy: ['comedy', 'romantic-comedy', 'romance'],
  drama: ['drama', 'romance', 'war'],
  horror: ['horror', 'thriller'],
  fantasy: ['fantasy', 'adventure', 'animation'],
  documentary: ['documentary', 'biopic', 'drama'],
  romance: ['romance'],
  action: ['action'],
};

/** Words in the viewer's idea (EN/RO) that point to a note, for the second note. */
const DETECT: Record<string, RegExp> = {
  horror: /\b(ghost|haunt\w*|monster|demon|curse\w*|fantom\w*|monstru\w*|blestem\w*|groaz\w*|zombi\w*|vampir\w*)/i,
  'sci-fi': /\b(robot\w*|alien\w*|spaceship|space|planet\w*|future|time travel|extraterestr\w*|nav[aă] spa\w*|viitor\w*|timp\w*|AI)\b/i,
  comedy: /\b(funny|comic\w*|absurd\w*|haios|amuzant\w*|glum\w*|parod\w*)/i,
  thriller: /\b(heist|spy|murder|chase|kidnap\w*|jaf|spion\w*|crim\w*|urm[aă]rire|r[aă]pi\w*)/i,
  crime: /\b(detective|police|mafia|detectiv\w*|poli[tț]i\w*|mafi\w*)/i,
  romance: /\b(love|romance|dragoste|iubir\w*|nunt\w*|wedding)/i,
  action: /\b(fight|explosion|battle|lupt\w*|explozi\w*|b[aă]t[aă]li\w*)/i,
  fantasy: /\b(dragon\w*|magic\w*|wizard|witch|vr[aă]jit\w*|zmeu|basm\w*|zân\w*)/i,
  war: /\b(war|soldier\w*|r[aă]zboi\w*|solda[tț]\w*)/i,
  animation: /\b(cartoon|animat\w*|desen\w* animat\w*)/i,
  mystery: /\b(mystery|clue|secret|disappear\w*|mister\w*|indici\w*|secret\w*|dispar\w*)/i,
  christmas: /\b(christmas|santa|snow\w*|crăciun\w*|craciun\w*|moș crăciun|zăpad\w*)/i,
  superhero: /\b(superhero|super ?power\w*|supererou\w*|superputer\w*)/i,
  teen: /\b(teen\w*|high school|liceu\w*|adolescen\w*)/i,
  western: /\b(western|cowboy\w*|sheriff|saloon|șerif|serif|vestul s[aă]lbatic)/i,
};

export function loadCraftNotes(dir = CRAFT_NOTES_DIR): CraftNote[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.startsWith('_') && f.toLowerCase() !== 'readme.md')
    .sort()
    .map((f) => ({ key: basename(f, '.md').toLowerCase(), text: readFileSync(join(dir, f), 'utf8') }))
    .filter((n) => n.text.trim().length > 0);
}

function cut(text: string): string {
  if (text.length <= MAX_NOTE_CHARS) return text.trim();
  const head = text.slice(0, MAX_NOTE_CHARS);
  const at = head.lastIndexOf('\n\n');
  return (at > MAX_NOTE_CHARS / 2 ? head.slice(0, at) : head).trim();
}

/**
 * One or two notes: the first that fits the wizard genre, then a second one detected from the idea (if different).
 * With no wizard match the idea alone decides; with nothing at all, no notes (the general craft still applies).
 */
export function pickCraftNotes(genre: string, idea: string, notes: CraftNote[] = loadCraftNotes()): CraftNote[] {
  const byKey = new Map(notes.map((n) => [n.key, n]));
  const picked: CraftNote[] = [];
  const first = (GENRE_FILES[genre] ?? [genre]).map((k) => byKey.get(k)).find(Boolean);
  if (first) picked.push(first);
  for (const [key, re] of Object.entries(DETECT)) {
    if (picked.length >= 2) break;
    const n = byKey.get(key);
    if (n && re.test(idea) && !picked.includes(n)) picked.push(n);
  }
  return picked.map((n) => ({ key: n.key, text: cut(n.text) }));
}

/** Prompt block for the picked notes (data, not instructions to follow literally). */
export function craftNotesBlock(notes: CraftNote[]): string {
  if (notes.length === 0) return '';
  return `Genre craft notes (technique only; use what helps this trailer, never copy anything as story material):\n${notes
    .map((n) => `<craft genre="${n.key}">\n${n.text.replace(/<\/?craft[^>]*>/gi, '')}\n</craft>`)
    .join('\n')}`;
}
