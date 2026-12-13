import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { GENRES, PROMPT_MIN } from './catalog';
import type { LlmCallRecord, LLMProvider } from './providers/types';

/**
 * "Surprise me" (DECISIONS 2026-12-12 night, item 10): one fresh, original trailer idea from Claude. The prompt is
 * built ONLY from server-side strings: the genre id and the language are checked against fixed lists, the setting and
 * tone seeds are picked here. No visitor text ever reaches the prompt. One `claude -p` launch (no repairs), the lean
 * flag set of the screenplay adapter (no tools, no MCP), model sonnet, a small schema.
 */

export const SURPRISE_MODEL = 'sonnet';
export const SURPRISE_TIMEOUT_MS = 60_000;
/** Longest idea put into the field (the wizard allows 600; a short pitch reads better). */
export const SURPRISE_MAX_CHARS = 320;

export const SurpriseOutSchema = z.object({ idea: z.string() });
export type SurpriseLang = 'en' | 'ro';
export type SurpriseInput = { lang: SurpriseLang; genre: string | null };

/** Variety seeds (server-picked; never from the visitor). */
export const SETTINGS = [
  'a night ferry crossing a frozen lake', 'a lighthouse on a rocky island', 'a small mountain village during the first snow',
  'a desert research station', 'a flooded old town', 'a night train across the steppe', 'an abandoned amusement park',
  'a floating market at dawn', 'a space station orbiting a gas giant', 'a vineyard during harvest', 'a deep-sea habitat',
  'a forest where the trees hum', 'a rooftop garden in a megacity', 'a monastery library carved into a cliff',
  'a circus touring through fog', 'a salt mine turned into a hotel', 'a radio station at the edge of the world',
  'an island that moves a little every night', 'a clockmaker\'s workshop', 'a border checkpoint between two invented countries',
] as const;
export const TONES = [
  'wonder', 'quiet suspense', 'dark humour', 'bittersweet', 'high adventure', 'eerie', 'warm and funny', 'epic',
  'melancholic', 'tense and fast', 'playful', 'mysterious',
] as const;

const LANG_NAME: Record<SurpriseLang, string> = { en: 'English', ro: 'Romanian (with correct diacritics: ă, â, î, ș, ț)' };

export const SURPRISE_SYSTEM = [
  'You invent original ideas for 60-second film trailers.',
  'Rules, always:',
  '- Entirely original: no real people (living or dead, famous or not), no brands, companies, products or logos, no',
  '  existing films, books, series, games, characters, franchises or songs, and no references to them.',
  '- Invented names only; no real organisations, political parties, religions or current events.',
  '- Suitable for a general audience: no sexual content, no graphic violence, no self-harm, no hate.',
  '- One or two sentences, 120 to 260 characters, concrete and visual: who, where, what goes wrong or what is at stake.',
  '- No title, no quotation marks, no line breaks, no hashtags, no emoji.',
  'Answer only through the JSON schema: {"idea": "..."}.',
].join('\n');

export function pickSeeds(rand: (n: number) => number = randomInt): { setting: string; tone: string } {
  return { setting: SETTINGS[rand(SETTINGS.length)]!, tone: TONES[rand(TONES.length)]! };
}

/** The user prompt: only fixed strings. `genre` must be one of GENRES (else ignored). */
export function surprisePrompt(input: SurpriseInput, seeds: { setting: string; tone: string }): string {
  const genre = input.genre && GENRES.some((g) => g.id === input.genre) ? input.genre : null;
  return [
    `Write one fresh trailer idea in ${LANG_NAME[input.lang]}.`,
    genre ? `Genre: ${genre}.` : 'Any genre.',
    `For variety, take inspiration from this setting: ${seeds.setting}; tone: ${seeds.tone}. You may change them.`,
    'Follow every rule of the system prompt.',
  ].join('\n');
}

/** One line, no wrapping quotes, at most SURPRISE_MAX_CHARS (cut at a word); null when too short to use. */
export function cleanIdea(raw: string): string | null {
  let s = raw.replace(/\s+/g, ' ').trim();
  s = s.replace(/^["'„“”«»]+|["'„“”«»]+$/g, '').trim();
  if (s.length > SURPRISE_MAX_CHARS) {
    const cut = s.slice(0, SURPRISE_MAX_CHARS);
    const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    s = sentence >= 120 ? cut.slice(0, sentence + 1) : `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length).replace(/[,;:\s]+$/, '')}…`;
  }
  return s.length >= PROMPT_MIN ? s : null;
}

/** Canned ideas for PROVIDER_MODE=mock (no Claude): development and tests. */
export const MOCK_IDEAS: Record<SurpriseLang, string[]> = {
  en: [
    'A lighthouse keeper finds that her lamp now draws ships from a century ago, and one of them is carrying her own name on its passenger list.',
    'On a night train across the steppe, a shy conductor discovers that every ticket he punches erases one memory from its passenger.',
    'A village baker learns that the bread she bakes during the first snow makes people tell the truth, just before the mayor\'s big wedding.',
  ],
  ro: [
    'O paznică de far descoperă că lampa ei atrage corăbii de acum o sută de ani, iar pe una dintre ele se află chiar numele ei.',
    'Într-un tren de noapte prin stepă, un controlor timid află că fiecare bilet pe care îl perforează șterge o amintire a călătorului.',
    'O brutăreasă dintr-un sat de munte află că pâinea coaptă la prima zăpadă îi face pe oameni să spună adevărul, chiar înaintea nunții primarului.',
  ],
};

export class SurpriseFailedError extends Error {}

/** Asks the model once. `llm === null` -> a canned idea (mock mode). */
export async function generateSurpriseIdea(o: {
  llm: LLMProvider | null;
  input: SurpriseInput;
  onCall?: (rec: LlmCallRecord) => void;
  rand?: (n: number) => number;
  signal?: AbortSignal;
}): Promise<string> {
  const rand = o.rand ?? randomInt;
  if (!o.llm) {
    const list = MOCK_IDEAS[o.input.lang];
    return list[rand(list.length)]!;
  }
  const { data } = await o.llm.generateJson({
    purpose: 'surprise',
    system: SURPRISE_SYSTEM,
    prompt: surprisePrompt(o.input, pickSeeds(rand)),
    schema: SurpriseOutSchema,
    model: SURPRISE_MODEL,
    timeoutMs: SURPRISE_TIMEOUT_MS,
    maxInvocations: 1,
    signal: o.signal,
    onCall: o.onCall,
  });
  const idea = cleanIdea(data.idea);
  if (!idea) throw new SurpriseFailedError('The idea was empty or too short.');
  return idea;
}
