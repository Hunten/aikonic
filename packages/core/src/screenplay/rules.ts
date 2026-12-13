import type { BibleOut, ChunkOut, LlmShot } from './llm';
import { VIDEO_DURATIONS, type Character, type ChunkSpec, type Screenplay, type ShotSpec, type VideoDuration } from './schema';

/**
 * Screenplay rules (PLAN-NEXT B2). Pure: no model call, no I/O. Every check returns `{fixed, errors, warnings}`:
 * - `fixed`: the normalised value (ids assigned, forbidden fields dropped, voiced shots lengthened to fit their words);
 * - `errors`: sent back to the model in a repair call (English, one line each);
 * - `warnings`: stored next to the screenplay and shown in the viewer.
 */
export type RuleResult<T> = { fixed: T; errors: string[]; warnings: string[] };

/**
 * Warnings are codes (the UI translates `spwarn.<code>`); `unused_character:<name>` carries the name after the colon.
 */
export const WARN = {
  dialogueRun: 'dialogue_run',
  noDialogue: 'no_dialogue',
  unused: (name: string) => `unused_character:${name}`,
  mouthCovered: (name: string) => `mouth_covered:${name}`,
} as const;

/**
 * Design details that can cover a speaker's lips (lip-sync risk, PLAN section 8). Only a warning: a keyword match is
 * too rough to spend a repair call on, and the bible is already checkpointed when the speakers are known.
 */
export const MOUTH_COVER = /\b(moustache|mustache|mustachio\w*|walrus|handlebar|mask(ed)?|veil(ed)?|balaclava|respirator|gag(ged)?|niqab|face ?scarf|bandana over)\b/i;

/**
 * Spoken words per shot length (DECISIONS 2026-12-12 late evening, Veo 3.1 Lite 4/6/8 s): about 8 words in a 4 s shot,
 * 12 in a 6 s shot and 17 in an 8 s shot (Romanian at about 2.4 words/s plus 0.7 s lead-in and tail). Applies to
 * dialogue lines and to narration (both are voiced and must fit the shot without a split).
 */
export const MAX_WORDS: Record<VideoDuration, number> = { 4: 8, 6: 12, 8: 17 };
export const MAX_LINE_WORDS = MAX_WORDS[8];
export const maxWordsFor = (durationSec: number): number =>
  durationSec <= 4 ? MAX_WORDS[4] : durationSec <= 6 ? MAX_WORDS[6] : MAX_LINE_WORDS;
/** Smallest clip length whose word limit fits `n` spoken words (undefined above the 8 s limit). */
export function durationForWords(n: number): VideoDuration | undefined {
  return VIDEO_DURATIONS.find((d) => n <= MAX_WORDS[d]);
}
const isVideoDuration = (d: number): d is VideoDuration => (VIDEO_DURATIONS as readonly number[]).includes(d);
export const MAX_SPEAKING = 4;
export const MAX_CHARACTERS = 6;
export const CHUNK_TOLERANCE_SEC = 10;
/** A non-final chunk may leave the running total at most this far from the outline (the last one can still fix it). */
export const RUNNING_TOLERANCE_SEC = 20;

export function totalRange(targetSec: number): [number, number] {
  return targetSec <= 60 ? [55, 65] : [570, 630];
}

/** Chunks per episode and seconds per chunk: 1 minute = 1 chunk (hook / turn / button); 10 minutes = 5 x 120 s. */
export function chunkPlan(targetSec: number): { chunks: number; secPerChunk: number } {
  return targetSec <= 60 ? { chunks: 1, secPerChunk: 60 } : { chunks: 5, secPerChunk: 120 };
}

/** Inline ElevenLabs direction tags such as `[whispers]` or `[pause 1s]`: not spoken, not counted. */
export const stripTags = (s: string): string => s.replace(/\[[^\]]*\]/g, ' ');
export const words = (s: string): number => stripTags(s).trim().split(/\s+/).filter(Boolean).length;
const blank = (s: string | undefined): boolean => s === undefined || s.trim() === '';

/** Character ids the server assigns: `c1`, `c2`, ... in bible order. */
export function characterId(i: number): string {
  return `c${i + 1}`;
}

// ---------------- bible ----------------

/** A character name without an id suffix such as " (c1)". */
export function plainName(name: string): string {
  return name.replace(/\s*\(\s*c\d+\s*\)\s*$/i, '').trim();
}

export function checkBible(out: BibleOut, targetSec: number): RuleResult<{ characters: Character[] }> {
  const errors: string[] = [];
  const plan = chunkPlan(targetSec);
  if (blank(out.title)) errors.push('title is empty');
  for (const k of ['palette', 'lenses', 'lighting'] as const) {
    if (blank(out.styleBible[k])) errors.push(`styleBible.${k} is empty`);
  }
  if (out.characters.length === 0) errors.push('at least one character is needed');
  if (out.characters.length > MAX_CHARACTERS) errors.push(`at most ${MAX_CHARACTERS} characters (got ${out.characters.length})`);
  const names = new Set<string>();
  out.characters.forEach((c, i) => {
    if (blank(c.name)) errors.push(`characters[${i}].name is empty`);
    if (blank(c.visualDescription)) errors.push(`characters[${i}].visualDescription is empty`);
    const key = c.name.trim().toLowerCase();
    if (names.has(key)) errors.push(`duplicate character name "${c.name}"`);
    names.add(key);
  });
  if (out.outline.length !== plan.chunks) {
    errors.push(`outline must have exactly ${plan.chunks} part(s), one per chunk (got ${out.outline.length})`);
  }
  out.outline.forEach((o, i) => {
    if (blank(o.act)) errors.push(`outline[${i}].act is empty`);
    if (blank(o.summary)) errors.push(`outline[${i}].summary is empty`);
    if (o.targetSec !== plan.secPerChunk) errors.push(`outline[${i}].targetSec must be ${plan.secPerChunk} (got ${o.targetSec})`);
  });
  const characters: Character[] = out.characters.map((c, i) => ({
    id: characterId(i),
    // Seen in the real run (B11): the model appended the id to the name ("Ionel Moraru (c1)"); strip it.
    name: plainName(c.name),
    visualDescription: c.visualDescription.trim(),
  }));
  return { fixed: { characters }, errors, warnings: [] };
}

// ---------------- chunk ----------------

/** Server-side normalisation of one chunk the model wrote (claude-cli output only; never applied to fixtures). */
export function normaliseChunk(out: ChunkOut, idx: number, act: string, opts: { endFrame: boolean }): ChunkSpec {
  const shots = out.shots.map((s: LlmShot, i): ShotSpec => {
    const dialogue = s.dialogue.map((d) => ({
      characterId: d.characterId.trim(),
      line: d.line.trim(),
      ...(blank(d.tone) ? {} : { tone: d.tone!.trim() }),
      offsetSec: 0,
    }));
    let durationSec = s.durationSec as ShotSpec['durationSec'];
    const spoken = s.kind === 'dialogue' && dialogue.length === 1 ? dialogue[0]!.line : s.kind === 'narration' ? (s.narration ?? '') : '';
    if (isVideoDuration(durationSec) && spoken) {
      // A voiced shot too short for its words is lengthened to the smallest clip that fits them (never shortened).
      const fit = durationForWords(words(spoken));
      if (fit !== undefined && fit > durationSec) durationSec = fit;
    }
    const shot: ShotSpec = {
      id: `c${idx}s${i + 1}`,
      kind: s.kind,
      durationSec,
      sceneLocation: s.sceneLocation.trim(),
      characters: s.characters.map((c) => c.trim()),
      startFramePrompt: s.startFramePrompt.trim(),
      videoMotionPrompt: s.videoMotionPrompt.trim(),
      dialogue,
    };
    if (opts.endFrame && !blank(s.endFramePrompt)) shot.endFramePrompt = s.endFramePrompt!.trim();
    if (!blank(s.narration)) shot.narration = s.narration!.trim();
    if (s.musicCue && !blank(s.musicCue.mood)) {
      shot.musicCue = { mood: s.musicCue.mood.trim(), intensity: Math.min(1, Math.max(0, s.musicCue.intensity)) };
    }
    if (!blank(s.sfxCue)) shot.sfxCue = s.sfxCue!.trim();
    // mockFail and voiceId are never taken from the model: the object above has no such keys.
    return shot;
  });
  return { idx, act, shots };
}

export type ChunkContext = {
  characterIds: string[];
  /** Outline target of this chunk, in seconds. */
  targetSec: number;
  /** Seconds of all previous chunks, and the outline target up to and including this chunk. */
  secondsBefore: number;
  cumulativeTargetSec: number;
  isLast: boolean;
  episodeTargetSec: number;
  /** Speaking character ids already used by previous chunks. */
  speakersBefore: string[];
};

const chunkSec = (c: ChunkSpec): number => c.shots.reduce((t, s) => t + s.durationSec, 0);

/** The voiced text of a shot (dialogue line or narration), '' for silent shots. */
const spokenText = (s: ShotSpec): string => (s.kind === 'dialogue' ? (s.dialogue[0]?.line ?? '') : s.kind === 'narration' ? (s.narration ?? '') : '');

/** Explains durations the server lengthened (a voiced shot counts as the smallest clip that fits its words). */
function bumpNote(c: ChunkSpec): string {
  const bumped = c.shots
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.kind !== 'silent' && s.durationSec > 4 && words(spokenText(s)) > maxWordsFor(s.durationSec - 2));
  return bumped.length
    ? `; note: shots ${bumped.map(({ i }) => `[${i}]`).join(', ')} count as longer clips because of their word count (max ${MAX_WORDS[4]} words for 4 s, ${MAX_WORDS[6]} for 6 s, ${MAX_WORDS[8]} for 8 s)`
    : '';
}

/** Shot-level checks (shared by chunk and whole-screenplay checks). */
function shotErrors(s: ShotSpec, known: Set<string>, where: string): string[] {
  const e: string[] = [];
  if (!isVideoDuration(s.durationSec)) e.push(`${where}: durationSec must be 4, 6 or 8 (got ${s.durationSec})`);
  if (blank(s.sceneLocation)) e.push(`${where}: sceneLocation is empty`);
  if (blank(s.startFramePrompt)) e.push(`${where}: startFramePrompt is empty`);
  if (blank(s.videoMotionPrompt)) e.push(`${where}: videoMotionPrompt is empty`);
  for (const c of s.characters) if (!known.has(c)) e.push(`${where}: unknown character "${c}"`);
  for (const d of s.dialogue) {
    if (!known.has(d.characterId)) e.push(`${where}: unknown speaker "${d.characterId}"`);
    if (blank(d.line)) e.push(`${where}: empty dialogue line`);
    const n = words(d.line);
    const max = maxWordsFor(s.durationSec);
    if (n > max) e.push(`${where}: dialogue line has ${n} words (max ${max} for a ${s.durationSec} s shot)`);
  }
  if (s.kind === 'dialogue') {
    const speaker = s.dialogue[0]?.characterId;
    if (s.dialogue.length !== 1 || s.characters.length !== 1 || speaker !== s.characters[0]) {
      e.push(`${where}: a dialogue shot needs exactly one line and exactly one on-screen character, who is the speaker`);
    }
    if (!blank(s.narration)) e.push(`${where}: a dialogue shot has no narration (no voice-over)`);
  } else if (s.kind === 'narration') {
    if (blank(s.narration)) e.push(`${where}: a narration shot needs narration text`);
    if (s.dialogue.length > 0) e.push(`${where}: a narration shot has no dialogue`);
    const n = words(s.narration ?? '');
    const max = maxWordsFor(s.durationSec);
    if (n > max) e.push(`${where}: narration has ${n} words (max ${max} for a ${s.durationSec} s shot)`);
  } else if (s.dialogue.length > 0 || !blank(s.narration)) {
    e.push(`${where}: a silent shot has no dialogue or narration`);
  }
  return e;
}

function speakersOf(shots: ShotSpec[]): string[] {
  return [...new Set(shots.flatMap((s) => s.dialogue.map((d) => d.characterId)))];
}

function dialogueRunWarning(shots: ShotSpec[]): string[] {
  let run = 0;
  for (const s of shots) {
    run = s.kind === 'dialogue' ? run + 1 : 0;
    if (run > 3) return [WARN.dialogueRun];
  }
  return [];
}

export function checkChunk(chunk: ChunkSpec, ctx: ChunkContext): RuleResult<ChunkSpec> {
  const errors: string[] = [];
  const known = new Set(ctx.characterIds);
  if (chunk.shots.length === 0) errors.push('the chunk has no shots');
  chunk.shots.forEach((s, i) => errors.push(...shotErrors(s, known, `shots[${i}]`)));
  const sec = chunkSec(chunk);
  if (Math.abs(sec - ctx.targetSec) > CHUNK_TOLERANCE_SEC) {
    errors.push(`the chunk lasts ${sec} s; it must be within ${CHUNK_TOLERANCE_SEC} s of its target ${ctx.targetSec} s${bumpNote(chunk)}`);
  }
  const total = ctx.secondsBefore + sec;
  if (ctx.isLast) {
    const [lo, hi] = totalRange(ctx.episodeTargetSec);
    if (total < lo || total > hi) {
      errors.push(`the episode would last ${total} s; it must be between ${lo} and ${hi} s (previous chunks: ${ctx.secondsBefore} s)${bumpNote(chunk)}`);
    }
  } else if (Math.abs(total - ctx.cumulativeTargetSec) > RUNNING_TOLERANCE_SEC) {
    errors.push(`after this chunk the episode is at ${total} s; it should be within ${RUNNING_TOLERANCE_SEC} s of ${ctx.cumulativeTargetSec} s`);
  }
  const speakers = new Set([...ctx.speakersBefore, ...speakersOf(chunk.shots)]);
  if (speakers.size > MAX_SPEAKING) errors.push(`at most ${MAX_SPEAKING} speaking characters in the episode (got ${speakers.size})`);
  return { fixed: chunk, errors, warnings: dialogueRunWarning(chunk.shots) };
}

// ---------------- whole screenplay ----------------

/** Whole-screenplay rules (after assembly; also run on the fixtures by tests). */
export function checkScreenplay(sp: Screenplay, episodeTargetSec: number): RuleResult<Screenplay> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const known = new Set(sp.characters.map((c) => c.id));
  const shots = sp.chunks.flatMap((c) => c.shots);
  sp.chunks.forEach((c, ci) => c.shots.forEach((s, si) => errors.push(...shotErrors(s, known, `chunks[${ci}].shots[${si}]`))));
  const total = shots.reduce((t, s) => t + s.durationSec, 0);
  const [lo, hi] = totalRange(episodeTargetSec);
  if (total < lo || total > hi) errors.push(`the episode lasts ${total} s; it must be between ${lo} and ${hi} s`);
  const plan = chunkPlan(episodeTargetSec);
  if (sp.chunks.length !== plan.chunks) errors.push(`expected ${plan.chunks} chunk(s), got ${sp.chunks.length}`);
  sp.chunks.forEach((c, ci) => {
    const sec = chunkSec(c);
    if (Math.abs(sec - plan.secPerChunk) > CHUNK_TOLERANCE_SEC) {
      errors.push(`chunks[${ci}] lasts ${sec} s; target ${plan.secPerChunk} s +/- ${CHUNK_TOLERANCE_SEC}`);
    }
  });
  const speakers = speakersOf(shots);
  if (speakers.length > MAX_SPEAKING) errors.push(`at most ${MAX_SPEAKING} speaking characters (got ${speakers.length})`);

  warnings.push(...dialogueRunWarning(shots));
  const used = new Set(shots.flatMap((s) => [...s.characters, ...s.dialogue.map((d) => d.characterId)]));
  for (const c of sp.characters) if (!used.has(c.id)) warnings.push(WARN.unused(c.name));
  if (!shots.some((s) => s.kind === 'dialogue')) warnings.push(WARN.noDialogue);
  const speakerIds = new Set(speakers);
  for (const c of sp.characters) if (speakerIds.has(c.id) && MOUTH_COVER.test(c.visualDescription)) warnings.push(WARN.mouthCovered(c.name));
  return { fixed: sp, errors, warnings: [...new Set(warnings)] };
}
