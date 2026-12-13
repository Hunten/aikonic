import { z } from 'zod';
import { SHOT_KINDS } from '../state/shot';

/**
 * LLM-facing schemas (PLAN-NEXT B1). Plain objects only: no refinements, no length/range limits, so the JSON
 * schema sent with `--json-schema` stays to types, enums and `required`. Lengths, durations and the dramatic rules
 * are checked afterwards by `rules.ts`; `ScreenplaySchema` (schema.ts) stays the stored format and the authority.
 * The server assigns character ids, chunk idx and shot ids and strips fields the model must not set.
 */

export const BibleOutSchema = z.object({
  declined: z.boolean(),
  crisis: z.boolean(),
  /** Short, kind explanation when declined (or the crisis message); empty otherwise. */
  message: z.string(),
  title: z.string(),
  logline: z.string(),
  /** 10-minute episodes: id of the story skeleton picked from the list in the prompt; empty for 1 minute. */
  skeletonId: z.string(),
  styleBible: z.object({
    palette: z.string(),
    lenses: z.string(),
    lighting: z.string(),
    rules: z.array(z.string()),
  }),
  characters: z.array(z.object({ name: z.string(), visualDescription: z.string() })),
  outline: z.array(z.object({ act: z.string(), summary: z.string(), targetSec: z.number() })),
});
export type BibleOut = z.infer<typeof BibleOutSchema>;

export const LlmShotSchema = z.object({
  kind: z.enum(SHOT_KINDS),
  durationSec: z.number(),
  sceneLocation: z.string(),
  /** Character ids (from the list in the prompt) visible in the shot. */
  characters: z.array(z.string()),
  startFramePrompt: z.string(),
  /** Only used with VIDEO_END_FRAME=true (paid 1080p); stripped otherwise. */
  endFramePrompt: z.string().optional(),
  videoMotionPrompt: z.string(),
  dialogue: z.array(z.object({ characterId: z.string(), line: z.string(), tone: z.string().optional() })),
  narration: z.string().optional(),
  musicCue: z.object({ mood: z.string(), intensity: z.number() }).optional(),
  sfxCue: z.string().optional(),
});
export type LlmShot = z.infer<typeof LlmShotSchema>;

export const ChunkOutSchema = z.object({
  shots: z.array(LlmShotSchema),
  /** Where the story, characters, props and light stand at the end of this chunk (fed to the next chunk). */
  continuity: z.string(),
});
export type ChunkOut = z.infer<typeof ChunkOutSchema>;

/** JSON schema for `--json-schema` (no `$schema` key: the CLI gets the bare schema object). */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}
