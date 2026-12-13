import { z } from 'zod';
import type { Env } from './env';

/** Snapshot of generation settings stored on the episode at creation (episodes.quality_profile). */
export const QualityProfileSchema = z.object({
  profile: z.enum(['free-720p', 'paid-1080p']),
  imageModel: z.string(),
  imageResolution: z.string(),
  videoModel: z.string(),
  videoResolution: z.enum(['720p', '1080p']),
  endFrame: z.boolean(),
  voiceProvider: z.string(),
  voiceModel: z.string(),
  lipsyncModel: z.string(),
  /** Relax (free on-site generations) applies to images and video when the profile is free-720p. */
  relax: z.boolean(),
  providerMode: z.enum(['mock', 'hybrid', 'live']),
  /**
   * `magnific-mcp` when the real pipeline makes the media (live mode, DECISIONS 2026-12-12 late evening): the estimate
   * then uses the Magnific MCP price table. Absent on older episodes and in mock/hybrid (their estimates are unchanged).
   */
  pipeline: z.literal('magnific-mcp').optional(),
});
export type QualityProfile = z.infer<typeof QualityProfileSchema>;

/** True when every media provider is the Magnific MCP pipeline (the only real media pipeline that exists). */
export function usesMagnificMcp(env: Env): boolean {
  const p = env.providers;
  return [p.image, p.video, p.voice, p.lipsync, p.sfx].every((x) => x === 'magnific-mcp');
}

/** Models of the Magnific MCP pipeline (DECISIONS 2026-12-12 late evening; tool parameters in providers/magnific-mcp/tools.ts). */
export const MCP_MODELS = {
  image: 'imagen-nano-banana-2-lite',
  video: 'google-veo3_1-lite',
  voice: 'eleven_v4',
  lipsync: 'latentsync',
} as const;

export function qualityProfileFromEnv(env: Env): QualityProfile {
  if (usesMagnificMcp(env)) {
    return {
      profile: env.QUALITY_PROFILE,
      imageModel: MCP_MODELS.image,
      imageResolution: '16:9',
      videoModel: MCP_MODELS.video,
      videoResolution: '720p',
      endFrame: false,
      voiceProvider: 'magnific-mcp',
      voiceModel: MCP_MODELS.voice,
      lipsyncModel: MCP_MODELS.lipsync,
      relax: false,
      providerMode: env.PROVIDER_MODE,
      pipeline: 'magnific-mcp',
    };
  }
  const voiceProvider = env.providers.voice === 'mock' ? env.VOICE_PROVIDER : env.providers.voice;
  return {
    profile: env.QUALITY_PROFILE,
    imageModel: env.IMAGE_MODEL,
    imageResolution: env.IMAGE_RESOLUTION,
    videoModel: env.VIDEO_MODEL,
    videoResolution: env.VIDEO_RESOLUTION,
    endFrame: env.VIDEO_END_FRAME,
    voiceProvider,
    voiceModel: voiceProvider === 'gemini' ? env.GEMINI_TTS_MODEL : voiceProvider,
    lipsyncModel: env.LIPSYNC_MODEL,
    relax: env.QUALITY_PROFILE === 'free-720p' && env.VIDEO_RESOLUTION === '720p',
    providerMode: env.PROVIDER_MODE,
  };
}
