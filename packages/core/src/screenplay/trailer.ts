import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../runner/files';
import { PermanentStepError, StepInterruptedError, type LlmCallRecord, type LLMProvider } from '../providers/types';
import { craftNotesBlock, pickCraftNotes, type CraftNote } from './craftNotes';
import { CRAFT_GENERAL } from './craft';
import { Budget, capError, metaPath, readJson, workDir } from './engine';
import { LlmShotSchema, type ChunkOut } from './llm';
import { formatRules, GENRE_NAMES, HARD_RULES, ideaBlock, languageName, type ScreenplayBrief } from './prompts';
import { characterId, checkChunk, checkScreenplay, MAX_CHARACTERS, MAX_SPEAKING, normaliseChunk, plainName } from './rules';
import { CharacterSchema, ScreenplaySchema, type Character, type ChunkSpec, type Screenplay, type ShotSpec } from './schema';

/**
 * 60-second trailer writer (DECISIONS 2026-12-12 "trailere de 60 s, paralelism maxim"): ONE `claude -p` call writes the
 * whole screenplay (expanded premise, characters with a visual prompt and a voice profile, 8-12 shots of 4/6/8 s with
 * start-frame prompt, motion prompt, voiced line or narration with ElevenLabs tags, SFX prompt). The answer is checked
 * by the same rules as before (repairs use the same 3-launch budget per manual-retry cycle) and written as a one-chunk
 * screenplay. Genre craft notes (technique only) are injected; the story must be original.
 */

export const TRAILER_PURPOSE = 'screenplay.trailer';
export const TRAILER_MIN_SHOTS = 8;
export const TRAILER_MAX_SHOTS = 12;

export const TrailerOutSchema = z.object({
  declined: z.boolean(),
  crisis: z.boolean(),
  message: z.string(),
  /** The viewer's idea expanded into a concrete premise (who, where, what goes wrong, what is at stake). */
  premise: z.string(),
  title: z.string(),
  logline: z.string(),
  styleBible: z.object({ palette: z.string(), lenses: z.string(), lighting: z.string(), rules: z.array(z.string()) }),
  characters: z.array(
    z.object({
      name: z.string(),
      visualDescription: z.string(),
      gender: z.enum(['female', 'male']),
      ageGroup: z.enum(['young', 'adult', 'older']),
    }),
  ),
  shots: z.array(LlmShotSchema),
});
export type TrailerOut = z.infer<typeof TrailerOutSchema>;

/** The original-story rule (item 4 of the decision): stated in the system prompt of every trailer call. */
export const ORIGINALITY_RULE = `Originality (hard rule): the story, the characters, their names and every line are your own invention for this viewer. Never reuse characters, plots, scenes, catchphrases or lines of existing films, series, books or games, and never quote a screenplay. The craft notes below describe technique only; they are not story material.`;

const TRAILER_CRAFT = `This is a 60-SECOND TRAILER, not a short film: it sells a film that does not exist yet.
- Structure: HOOK (1-2 shots, the first image raises a question within 3 seconds) -> ESCALATION (3-5 shots: the world, the want, the threat, each shot raising the stakes) -> REVEAL (1-3 shots: the twist, the face of the danger or the emotional core) -> TITLE (the last shot: a striking final image; narration or the last line may say the title).
- Every shot is a moment from the bigger film, cut for rhythm: no shot just walks or waits. Alternate wide and close, quiet and loud.
- Few words: trailer lines are short and loaded. Most shots are silent or narration; dialogue shots are the punchlines.
- 1-3 characters, each instantly readable from the image.`;

export function trailerSystemPrompt(brief: ScreenplayBrief, notes: CraftNote[]): string {
  return [HARD_RULES, ORIGINALITY_RULE, CRAFT_GENERAL, TRAILER_CRAFT, craftNotesBlock(notes), formatRules(brief, { trailer: true })]
    .filter(Boolean)
    .join('\n\n');
}

export function trailerPrompt(brief: ScreenplayBrief): string {
  return `Write the whole trailer in one answer: a ${GENRE_NAMES[brief.genre] ?? brief.genre} trailer of 60 seconds (shots adding up to 55-65 seconds), based on the viewer's idea:

${ideaBlock(brief.prompt)}

Work in this order:
1. premise: the idea may be vague or only a few words. First expand it into a concrete, original premise in English (2-4 sentences: who, where, what goes wrong, what is at stake, what is the twist).
2. title and logline in ${languageName(brief.language)}; a style bible in English (palette, lenses, lighting, 2-4 continuity rules).
3. characters: 1-${MAX_CHARACTERS} (at most ${MAX_SPEAKING} speak), plain names without ids (ids c1, c2, ... follow list order), each with a precise visual description in English that an image model can repeat word for word in every shot (age, face, hair, clothes, one distinctive detail; speakers keep the mouth fully visible: no moustache or beard over the lips, no mask), gender (female or male, for the voice) and ageGroup (young, adult or older).
4. shots: ${TRAILER_MIN_SHOTS}-${TRAILER_MAX_SHOTS} shots in trailer order, each 4, 6 or 8 seconds, total 55-65 seconds. Every startFramePrompt repeats the full visual description of each character in frame, word for word, plus the style bible. Every shot has an sfxCue. Follow the continuity rules: one simple action per shot, no handling of glasses, hats, masks or jewellery, nothing put on or taken off, hands away from the face, same clothes and accessories in every shot, nothing appears or disappears.

If you decline, set declined=true (and crisis=true when it applies), write the message, and fill the other fields with empty strings and empty lists.`;
}

/** Server-side normalisation and rule check of one trailer answer. */
export function checkTrailer(out: TrailerOut): { characters: Character[]; chunk: ChunkSpec; errors: string[] } {
  const errors: string[] = [];
  if (!out.title.trim()) errors.push('title is empty');
  if (!out.premise.trim()) errors.push('premise is empty');
  for (const k of ['palette', 'lenses', 'lighting'] as const) if (!out.styleBible[k].trim()) errors.push(`styleBible.${k} is empty`);
  if (out.characters.length === 0) errors.push('at least one character is needed');
  if (out.characters.length > MAX_CHARACTERS) errors.push(`at most ${MAX_CHARACTERS} characters (got ${out.characters.length})`);
  const characters: Character[] = out.characters.map((c, i) => ({
    id: characterId(i),
    name: plainName(c.name),
    visualDescription: c.visualDescription.trim(),
    gender: c.gender,
    ageGroup: c.ageGroup,
  }));
  characters.forEach((c, i) => {
    if (!c.name) errors.push(`characters[${i}].name is empty`);
    if (!c.visualDescription) errors.push(`characters[${i}].visualDescription is empty`);
  });
  const n = out.shots.length;
  if (n < TRAILER_MIN_SHOTS || n > TRAILER_MAX_SHOTS) errors.push(`a trailer has ${TRAILER_MIN_SHOTS}-${TRAILER_MAX_SHOTS} shots (got ${n})`);
  const chunk = normaliseChunk({ shots: out.shots, continuity: '' } satisfies ChunkOut, 0, 'Trailer', { endFrame: false });
  for (const s of chunk.shots) if (!s.sfxCue) s.sfxCue = `ambience of ${s.sceneLocation}`.slice(0, 200);
  errors.push(
    ...checkChunk(chunk, {
      characterIds: characters.map((c) => c.id),
      targetSec: 60,
      secondsBefore: 0,
      cumulativeTargetSec: 60,
      isLast: true,
      episodeTargetSec: 60,
      speakersBefore: [],
    }).errors,
  );
  return { characters, chunk, errors };
}

export type TrailerArgs = {
  llm: LLMProvider;
  brief: ScreenplayBrief;
  dir: string;
  model: string;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  onProgress?: (p: { done: number; total: number }) => void;
  onCall?: (rec: LlmCallRecord) => void;
  cycle?: number;
  /** Craft notes override (tests); default: picked from the bundled notes by genre and idea. */
  notes?: CraftNote[];
};

const TrailerCheckpoint = z.object({ screenplay: z.unknown(), premise: z.string(), notes: z.array(z.string()) });

/** One call -> `screenplay.json` (+ meta). A finished answer is checkpointed, so a restart does not call again. */
export async function writeTrailer(a: TrailerArgs): Promise<{ screenplay: Screenplay; warnings: string[] }> {
  const { llm, brief, dir } = a;
  const cpPath = join(workDir(dir), 'trailer.json');
  const budget = new Budget(dir, a.cycle ?? 0);
  const notes = a.notes ?? pickCraftNotes(brief.genre, brief.prompt);
  a.onProgress?.({ done: 0, total: 1 });
  let raw: unknown = readJson(cpPath, TrailerCheckpoint)?.screenplay;
  let premise = readJson(cpPath, TrailerCheckpoint)?.premise ?? '';
  if (raw === undefined) {
    const purpose = TRAILER_PURPOSE;
    if (a.signal?.aborted || a.shouldStop?.()) throw new StepInterruptedError();
    const left = budget.remaining(purpose);
    if (left <= 0) throw capError(budget, purpose);
    const { data } = await llm.generateJson<TrailerOut>({
      purpose,
      system: trailerSystemPrompt(brief, notes),
      prompt: trailerPrompt(brief),
      schema: TrailerOutSchema,
      model: a.model,
      maxInvocations: left,
      signal: a.signal,
      logDir: join(dir, 'llm'),
      onCall: (rec) => {
        budget.record(rec);
        a.onCall?.(rec);
      },
      beforeLaunch: (attempt) => {
        if (a.signal?.aborted) throw new StepInterruptedError();
        if (attempt > 1 && a.shouldStop?.()) throw new StepInterruptedError();
        if (budget.remaining(purpose) <= 0) throw capError(budget, purpose);
        budget.launch(purpose);
      },
      validate: llm.normalises ? (d) => (d.declined ? [] : checkTrailer(d).errors) : undefined,
    });
    if (data.declined) {
      const msg = data.message.trim() || 'Claude declined to write this trailer.';
      throw new PermanentStepError(msg.slice(0, 500), data.crisis ? 'declined_crisis' : 'declined');
    }
    let characters: Character[];
    let chunk: ChunkSpec;
    if (llm.normalises) {
      ({ characters, chunk } = checkTrailer(data));
    } else {
      // Fixture answers (mock LLM) carry their own ids and are used as they are.
      characters = z.array(CharacterSchema).parse(data.characters);
      chunk = { idx: 0, act: 'Trailer', shots: data.shots as unknown as ShotSpec[] };
    }
    premise = data.premise.trim();
    raw = {
      title: data.title.trim(),
      ...(data.logline.trim() ? { logline: data.logline.trim() } : {}),
      styleBible: { ...data.styleBible, rules: data.styleBible.rules.map((r) => r.trim()).filter(Boolean) },
      characters,
      chunks: [chunk],
    };
    writeFileAtomic(cpPath, JSON.stringify({ screenplay: raw, premise, notes: notes.map((n) => n.key) }, null, 2));
  }
  const parsed = ScreenplaySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || 'screenplay'}: ${i.message}`);
    throw new PermanentStepError(`The trailer screenplay is invalid: ${issues.join('; ')}`, 'screenplay_invalid');
  }
  const whole = checkScreenplay(parsed.data, 60);
  if (whole.errors.length > 0) {
    throw new PermanentStepError(`The trailer screenplay breaks the rules: ${whole.errors.slice(0, 8).join('; ')}`, 'screenplay_invalid');
  }
  writeFileAtomic(join(dir, 'screenplay.json'), JSON.stringify(parsed.data, null, 2));
  writeFileAtomic(
    metaPath(dir),
    JSON.stringify({ warnings: whole.warnings, skeletonId: '', premise, craftNotes: notes.map((n) => n.key) }, null, 2),
  );
  a.onProgress?.({ done: 1, total: 1 });
  return { screenplay: parsed.data, warnings: whole.warnings };
}
