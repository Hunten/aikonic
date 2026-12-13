import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../runner/files';
import {
  PermanentStepError,
  StepInterruptedError,
  type LlmCallRecord,
  type LLMProvider,
} from '../providers/types';
import { BibleOutSchema, ChunkOutSchema, type BibleOut, type ChunkOut } from './llm';
import { biblePrompt, chunkPrompt, systemPrompt, type ScreenplayBrief } from './prompts';
import { checkBible, checkChunk, checkScreenplay, chunkPlan, normaliseChunk } from './rules';
import { CharacterSchema, ChunkSpecSchema, ScreenplaySchema, type Character, type ChunkSpec, type Screenplay, type ShotSpec } from './schema';

/**
 * Screenplay engine (PLAN-NEXT B5): one bible call, then one call per chunk in order, each given the bible, the
 * outline and the previous chunk's continuity. Every valid call is checkpointed atomically under `dir/work/`, so a
 * pause, crash, limit or a switch to another Claude account continues at the next call. Then the screenplay is
 * assembled, validated (schema + whole-screenplay rules) and written to `dir/screenplay.json`.
 */

/**
 * Process launches per call (first call + repairs) per manual-retry cycle. Every launch is persisted before the process
 * starts, so restarts, runner retries and repairs all draw from the same budget. Only launches whose outcome was a
 * usage limit, a login problem or a missing binary are given back (those pause the episode for a person anyway); an
 * aborted or lost launch (server stop or crash mid-call) stays counted.
 */
export const MAX_INVOCATIONS_PER_CALL = 3;

export type EngineArgs = {
  llm: LLMProvider;
  brief: ScreenplayBrief;
  /** Episode folder (data/episodes/<id>). */
  dir: string;
  models: { bible: string; chunks: string };
  /** VIDEO_END_FRAME (paid 1080p): keep the model's endFramePrompt. */
  endFrame: boolean;
  signal?: AbortSignal;
  /** Checked before every call: true = stop here (user pause); the finished calls stay checkpointed. */
  shouldStop?: () => boolean;
  onProgress?: (p: { done: number; total: number }) => void;
  onCall?: (rec: LlmCallRecord) => void;
  /** Manual-retry cycle of the step: a new cycle gives every call a fresh budget of 3 invocations. */
  cycle?: number;
};

export type EngineResult = { screenplay: Screenplay; warnings: string[]; skeletonId: string };

const BibleCheckpoint = z.object({ bible: BibleOutSchema, characters: z.array(CharacterSchema) });
const ChunkCheckpoint = z.object({ chunk: ChunkSpecSchema, continuity: z.string() });
const Attempts = z.object({
  cycle: z.number(),
  /** Invocations that returned an answer or a counted failure. */
  counts: z.record(z.string(), z.number()).default({}),
  /** Launches recorded before the process started (REVIEW-PHASE2 finding 2). */
  launches: z.record(z.string(), z.number()).default({}),
  lastErrors: z.record(z.string(), z.string()).default({}),
});
type Attempts = z.infer<typeof Attempts>;

export const workDir = (dir: string) => join(dir, 'work');
const biblePath = (dir: string) => join(workDir(dir), 'bible.json');
const chunkPath = (dir: string, i: number) => join(workDir(dir), `chunk-${i}.json`);
const attemptsPath = (dir: string) => join(workDir(dir), 'attempts.json');
export const metaPath = (dir: string) => join(dir, 'screenplay-meta.json');

export function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
  if (!existsSync(path)) return null;
  try {
    const r = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Progress from the checkpoints on disk (also used by the API after a reload). */
export function screenplayProgress(dir: string, targetSec: number): { done: number; total: number } {
  const total = 1 + chunkPlan(targetSec).chunks;
  if (!existsSync(workDir(dir))) return { done: 0, total };
  const files = readdirSync(workDir(dir));
  const done = (files.includes('bible.json') ? 1 : 0) + files.filter((f) => /^chunk-\d+\.json$/.test(f)).length;
  return { done: Math.min(done, total), total };
}

/** Stored rule warnings and skeleton of a written screenplay (empty when absent). */
export function readScreenplayMeta(dir: string): { warnings: string[]; skeletonId: string } {
  return readJson(metaPath(dir), z.object({ warnings: z.array(z.string()), skeletonId: z.string() })) ?? { warnings: [], skeletonId: '' };
}

/** Per-call invocation budget, persisted so the runner's own automatic retries cannot multiply it. */
export class Budget {
  private state: Attempts;
  constructor(
    private readonly dir: string,
    cycle: number,
  ) {
    const prev = readJson(attemptsPath(dir), Attempts);
    this.state = prev && prev.cycle === cycle ? prev : { cycle, counts: {}, launches: {}, lastErrors: {} };
  }
  /** Launches used: never fewer than the counted answers (files written before launches were recorded). */
  used(purpose: string): number {
    return Math.max(this.state.launches[purpose] ?? 0, this.state.counts[purpose] ?? 0);
  }
  remaining(purpose: string): number {
    return MAX_INVOCATIONS_PER_CALL - this.used(purpose);
  }
  /** Launches that never returned a result (aborted or lost in a restart). */
  unanswered(purpose: string): number {
    return Math.max(0, this.used(purpose) - (this.state.counts[purpose] ?? 0));
  }
  lastError(purpose: string): string {
    return this.state.lastErrors[purpose] ?? '';
  }
  private save(): void {
    writeFileAtomic(attemptsPath(this.dir), JSON.stringify(this.state));
  }
  /** Persists one launch; called right before the process starts. */
  launch(purpose: string): void {
    this.state.launches[purpose] = this.used(purpose) + 1;
    this.save();
  }
  record(rec: LlmCallRecord): void {
    if (rec.countsAgainstBudget) {
      this.state.counts[rec.purpose] = (this.state.counts[rec.purpose] ?? 0) + 1;
      if (rec.error) this.state.lastErrors[rec.purpose] = rec.error;
    } else if (rec.error !== 'aborted') {
      // limit / login / missing binary: the launch is given back (the episode pauses for a person).
      this.state.launches[rec.purpose] = Math.max(0, (this.state.launches[rec.purpose] ?? 0) - 1);
    }
    this.save();
  }
}

/** The cap is reached: a readable reason (the code is translated in the UI, `fail.<code>`). */
export function capError(budget: Budget, purpose: string): PermanentStepError {
  const lost = budget.unanswered(purpose);
  if (lost > 0) {
    return new PermanentStepError(
      `Claude was started ${budget.used(purpose)} times for ${purpose} (limit ${MAX_INVOCATIONS_PER_CALL}); ${lost} of them ended without an answer because the server stopped or restarted during the call. Nothing more is started automatically; press Retry to allow ${MAX_INVOCATIONS_PER_CALL} new calls.`,
      'screenplay_launch_limit',
    );
  }
  return new PermanentStepError(
    `No valid ${purpose} answer after ${MAX_INVOCATIONS_PER_CALL} calls. Last problem: ${budget.lastError(purpose) || 'unknown'}`,
    'screenplay_invalid',
  );
}

export async function writeScreenplay(a: EngineArgs): Promise<EngineResult> {
  const { llm, brief, dir } = a;
  const plan = chunkPlan(brief.targetSec);
  const total = 1 + plan.chunks;
  const budget = new Budget(dir, a.cycle ?? 0);
  const system = systemPrompt(brief);
  let done = 0;
  const progress = () => a.onProgress?.({ done, total });

  const beforeCall = (purpose: string) => {
    if (a.signal?.aborted) throw new StepInterruptedError();
    if (a.shouldStop?.()) throw new StepInterruptedError();
    const left = budget.remaining(purpose);
    if (left <= 0) throw capError(budget, purpose);
    return left;
  };
  /** Before every process launch, repairs included: pause check, cap check, then the launch is persisted. */
  const beforeLaunch = (purpose: string) => (attempt: number) => {
    if (a.signal?.aborted) throw new StepInterruptedError();
    // REVIEW-PHASE2 finding 6: a user pause also stops between repair calls.
    if (attempt > 1 && a.shouldStop?.()) throw new StepInterruptedError();
    if (budget.remaining(purpose) <= 0) throw capError(budget, purpose);
    budget.launch(purpose);
  };
  const onCall = (rec: LlmCallRecord) => {
    budget.record(rec);
    a.onCall?.(rec);
  };

  // ---- bible ----
  let bibleCp = readJson(biblePath(dir), BibleCheckpoint);
  if (!bibleCp) {
    const purpose = 'screenplay.bible';
    const left = beforeCall(purpose);
    const { data } = await llm.generateJson<BibleOut>({
      purpose,
      system,
      prompt: biblePrompt(brief),
      schema: BibleOutSchema,
      model: a.models.bible,
      maxInvocations: left,
      signal: a.signal,
      logDir: join(dir, 'llm'),
      onCall,
      beforeLaunch: beforeLaunch(purpose),
      validate: llm.normalises ? (d) => (d.declined ? [] : checkBible(d, brief.targetSec).errors) : undefined,
    });
    if (data.declined) {
      const msg = data.message.trim() || 'Claude declined to write this episode.';
      throw new PermanentStepError(msg.slice(0, 500), data.crisis ? 'declined_crisis' : 'declined');
    }
    // Fixture answers carry their own character ids; model answers get server-assigned ones.
    const characters: Character[] = llm.normalises
      ? checkBible(data, brief.targetSec).fixed.characters
      : z.array(CharacterSchema).parse(data.characters);
    bibleCp = { bible: data, characters };
    writeFileAtomic(biblePath(dir), JSON.stringify(bibleCp, null, 2));
  }
  done = 1;
  progress();
  const { bible, characters } = bibleCp;
  const characterIds = characters.map((c) => c.id);

  // ---- chunks ----
  const chunks: ChunkSpec[] = [];
  let continuity: string | null = null;
  let secondsBefore = 0;
  let cumulativeTarget = 0;
  const speakersBefore = new Set<string>();
  for (let i = 0; i < bible.outline.length; i++) {
    const part = bible.outline[i]!;
    cumulativeTarget += part.targetSec;
    const ctx = {
      characterIds,
      targetSec: part.targetSec,
      secondsBefore,
      cumulativeTargetSec: cumulativeTarget,
      isLast: i === bible.outline.length - 1,
      episodeTargetSec: brief.targetSec,
      speakersBefore: [...speakersBefore],
    };
    let cp = readJson(chunkPath(dir, i), ChunkCheckpoint);
    if (!cp) {
      const purpose = `screenplay.chunk.${i}`;
      const left = beforeCall(purpose);
      const prompt = chunkPrompt({ brief, bible, characters, idx: i, secondsBefore, previousContinuity: continuity });
      const normalise = (out: ChunkOut) => normaliseChunk(out, i, part.act, { endFrame: a.endFrame });
      const { data } = await llm.generateJson<ChunkOut>({
        purpose,
        system,
        prompt,
        schema: ChunkOutSchema,
        model: a.models.chunks,
        maxInvocations: left,
        signal: a.signal,
        logDir: join(dir, 'llm'),
        onCall,
        beforeLaunch: beforeLaunch(purpose),
        validate: llm.normalises ? (out) => checkChunk(normalise(out), ctx).errors : undefined,
      });
      const chunk: ChunkSpec = llm.normalises
        ? normalise(data)
        : { idx: i, act: part.act, shots: data.shots as unknown as ShotSpec[] };
      cp = { chunk, continuity: data.continuity };
      writeFileAtomic(chunkPath(dir, i), JSON.stringify(cp, null, 2));
    }
    chunks.push(cp.chunk);
    continuity = cp.continuity;
    secondsBefore += cp.chunk.shots.reduce((t, s) => t + s.durationSec, 0);
    for (const s of cp.chunk.shots) for (const d of s.dialogue) speakersBefore.add(d.characterId);
    done = 2 + i;
    progress();
  }

  // ---- assemble ----
  const raw = {
    title: bible.title.trim(),
    ...(bible.logline.trim() ? { logline: bible.logline.trim() } : {}),
    styleBible: { ...bible.styleBible, rules: bible.styleBible.rules.map((r) => r.trim()).filter(Boolean) },
    characters,
    chunks,
  };
  const parsed = ScreenplaySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || 'screenplay'}: ${i.message}`);
    throw new PermanentStepError(`The assembled screenplay is invalid: ${issues.join('; ')}`, 'screenplay_invalid');
  }
  const whole = checkScreenplay(parsed.data, brief.targetSec);
  if (whole.errors.length > 0) {
    throw new PermanentStepError(`The assembled screenplay breaks the rules: ${whole.errors.slice(0, 8).join('; ')}`, 'screenplay_invalid');
  }
  writeFileAtomic(join(dir, 'screenplay.json'), JSON.stringify(parsed.data, null, 2));
  writeFileAtomic(metaPath(dir), JSON.stringify({ warnings: whole.warnings, skeletonId: bible.skeletonId }, null, 2));
  return { screenplay: parsed.data, warnings: whole.warnings, skeletonId: bible.skeletonId };
}
