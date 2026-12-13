import { z } from 'zod';
import { SHOT_KINDS } from '../state/shot';

/**
 * Screenplay schema (SPEC stage 2, PLAN sections 8 and 15/T5).
 * - durationSec is 4, 6 or 8 for new screenplays (Veo 3.1 Lite durations, DECISIONS 2026-12-12 late evening); the stored
 *   schema still reads the legacy 5 and 10 (Kling 2.5) so older rows and files keep loading; `rules.ts` refuses them.
 * - endFramePrompt is optional (used only with VIDEO_END_FRAME=true).
 * - a dialogue shot has exactly one speaker, on camera, and exactly one line.
 */

/** Clip lengths the video model makes (Veo 3.1 Lite): new screenplays use only these. */
export const VIDEO_DURATIONS = [4, 6, 8] as const;
export type VideoDuration = (typeof VIDEO_DURATIONS)[number];
/** Stored format: the new lengths plus the legacy 5 and 10 (read-only tolerance for older episodes). */
export const DurationSec = z.union([z.literal(4), z.literal(5), z.literal(6), z.literal(8), z.literal(10)]);

export const StyleBibleSchema = z.object({
  palette: z.string().min(1),
  lenses: z.string().min(1),
  lighting: z.string().min(1),
  rules: z.array(z.string().min(1)).default([]),
});
export type StyleBible = z.infer<typeof StyleBibleSchema>;

export const CharacterSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  visualDescription: z.string().min(1),
  voiceId: z.string().optional(),
  /** Voice profile (trailer writer): picks one stable Romanian ElevenLabs voice per character. */
  gender: z.enum(['female', 'male']).optional(),
  ageGroup: z.enum(['young', 'adult', 'older']).optional(),
});
export type Character = z.infer<typeof CharacterSchema>;

export const DialogueLineSchema = z.object({
  characterId: z.string().min(1),
  line: z.string().min(1),
  tone: z.string().optional(),
  offsetSec: z.number().min(0).default(0),
});

export const MusicCueSchema = z.object({
  mood: z.string().min(1),
  intensity: z.number().min(0).max(1),
  transition: z.string().optional(),
});

export const ShotSpecSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(SHOT_KINDS),
    durationSec: DurationSec,
    sceneLocation: z.string().min(1),
    characters: z.array(z.string().min(1)).default([]),
    startFramePrompt: z.string().min(1),
    endFramePrompt: z.string().min(1).optional(),
    videoMotionPrompt: z.string().min(1),
    dialogue: z.array(DialogueLineSchema).default([]),
    narration: z.string().min(1).optional(),
    musicCue: MusicCueSchema.optional(),
    sfxCue: z.string().optional(),
    /** Set by TIMING on shots created by a split: 1 for children, 2 for grandchildren (never from the model). */
    splitDepth: z.number().int().min(1).optional(),
    /** Set by TIMING on every other split child: alternate framing to hide the cut (never from the model). */
    framingNote: z.string().optional(),
    /** Mock mode only: the shot fails once so Retry can be exercised. */
    mockFail: z.boolean().optional(),
  })
  .superRefine((s, ctx) => {
    if (s.kind === 'dialogue') {
      if (s.dialogue.length !== 1) {
        ctx.addIssue({ code: 'custom', path: ['dialogue'], message: 'a dialogue shot has exactly one line' });
      }
      if (s.characters.length !== 1) {
        ctx.addIssue({ code: 'custom', path: ['characters'], message: 'a dialogue shot has exactly one speaker on camera' });
      }
      const speaker = s.dialogue[0]?.characterId;
      if (speaker !== undefined && s.characters[0] !== undefined && speaker !== s.characters[0]) {
        ctx.addIssue({ code: 'custom', path: ['dialogue', 0, 'characterId'], message: 'the speaker must be the character in frame' });
      }
      if (s.narration) {
        ctx.addIssue({ code: 'custom', path: ['narration'], message: 'a dialogue shot has no narration' });
      }
    } else if (s.kind === 'narration') {
      if (!s.narration) ctx.addIssue({ code: 'custom', path: ['narration'], message: 'a narration shot needs narration text' });
      if (s.dialogue.length > 0) ctx.addIssue({ code: 'custom', path: ['dialogue'], message: 'a narration shot has no dialogue' });
    } else {
      if (s.narration || s.dialogue.length > 0) {
        ctx.addIssue({ code: 'custom', path: ['kind'], message: 'a silent shot has no dialogue or narration' });
      }
    }
  });
export type ShotSpec = z.infer<typeof ShotSpecSchema>;

export const ChunkSpecSchema = z.object({
  idx: z.number().int().min(0),
  act: z.string().min(1),
  shots: z.array(ShotSpecSchema).min(1),
});
export type ChunkSpec = z.infer<typeof ChunkSpecSchema>;

export const ScreenplaySchema = z
  .object({
    title: z.string().min(1),
    logline: z.string().optional(),
    styleBible: StyleBibleSchema,
    characters: z.array(CharacterSchema),
    chunks: z.array(ChunkSpecSchema).min(1),
  })
  .superRefine((sp, ctx) => {
    const ids = new Set(sp.characters.map((c) => c.id));
    const shotIds = new Set<string>();
    sp.chunks.forEach((c, ci) => {
      if (c.idx !== ci) ctx.addIssue({ code: 'custom', path: ['chunks', ci, 'idx'], message: 'chunk idx must be 0..n-1 in order' });
      c.shots.forEach((s, si) => {
        if (shotIds.has(s.id)) ctx.addIssue({ code: 'custom', path: ['chunks', ci, 'shots', si, 'id'], message: `duplicate shot id ${s.id}` });
        shotIds.add(s.id);
        for (const ch of s.characters) {
          if (!ids.has(ch)) {
            ctx.addIssue({ code: 'custom', path: ['chunks', ci, 'shots', si, 'characters'], message: `unknown character ${ch}` });
          }
        }
      });
    });
  });
export type Screenplay = z.infer<typeof ScreenplaySchema>;

export function screenplayDurationSec(sp: Screenplay): number {
  return sp.chunks.reduce((t, c) => t + c.shots.reduce((u, s) => u + s.durationSec, 0), 0);
}
