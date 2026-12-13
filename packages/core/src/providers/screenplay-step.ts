import { writeScreenplay } from '../screenplay/engine';
import { writeTrailer } from '../screenplay/trailer';
import type { StepContext, StepResult } from './registry';
import type { LLMProvider } from './types';

/** `trailer`: the one-call model for 60 s trailers (SCREENPLAY_MODEL); bible/chunks: legacy 10-minute engine. */
export type ScreenplayModels = { bible: string; chunks: string; trailer?: string };

/**
 * The SCREENPLAY step (PLAN-NEXT B6): always the engine, with the mock LLM (fixtures) or `claude -p`.
 * A free login check runs before the first call of the step; logged out pauses before anything is spent.
 */
export async function runScreenplayStep(ctx: StepContext, llm: LLMProvider, models: ScreenplayModels): Promise<StepResult> {
  const ep = ctx.episode;
  if (llm.checkLogin) await llm.checkLogin(ctx.signal);
  if (ep.targetSec <= 60) {
    // DECISIONS 2026-12-12 "trailere de 60 s": one call writes the whole trailer.
    const t = await writeTrailer({
      llm,
      brief: { prompt: ep.prompt, genre: ep.genre, visualStyle: ep.visualStyle, language: ep.language, aspect: ep.aspect, targetSec: 60 },
      dir: ctx.episodeDir,
      model: models.trailer ?? models.bible,
      signal: ctx.signal,
      shouldStop: ctx.shouldStop,
      onProgress: ctx.onProgress,
      onCall: ctx.onLlmCall,
      cycle: Number(ctx.step.outputMeta?.cycle ?? 0),
    });
    return { credits: 0, usdMicros: 0, outputMeta: { llm: llm.id, warnings: t.warnings.length, writer: 'trailer' } };
  }
  const r = await writeScreenplay({
    llm,
    brief: {
      prompt: ep.prompt,
      genre: ep.genre,
      visualStyle: ep.visualStyle,
      language: ep.language,
      aspect: ep.aspect,
      targetSec: ep.targetSec,
    },
    dir: ctx.episodeDir,
    models,
    endFrame: ep.qualityProfile.endFrame,
    signal: ctx.signal,
    shouldStop: ctx.shouldStop,
    onProgress: ctx.onProgress,
    onCall: ctx.onLlmCall,
    cycle: Number(ctx.step.outputMeta?.cycle ?? 0),
  });
  return { credits: 0, usdMicros: 0, outputMeta: { llm: llm.id, warnings: r.warnings.length } };
}
