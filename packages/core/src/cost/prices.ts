/**
 * Price table (PLAN section 11). Values from docs/DECISIONS.md (Magnific simulate_cost / catalog, 2026-12-12)
 * and the official Gemini TTS pricing page. Nothing here was generated or paid for.
 */
export type Price = { value: number; unit: string; source: string; checkedAt: string; note?: string };

const MAGNIFIC = 'Magnific simulate_cost / catalog (docs/DECISIONS.md)';
const MAGNIFIC_FREE = 'Magnific free-gens page /ai/docs/free-gens-models (docs/DECISIONS.md)';
const GEMINI = 'Google AI Studio Gemini TTS pricing page (docs/PLAN.md section 10)';
const CHECKED = '2026-12-12';

export const PRICES = {
  imageNanoBanana2_1k: { value: 75, unit: 'credits/image', source: MAGNIFIC, checkedAt: CHECKED },
  imageNanoBananaPro_1k: { value: 75, unit: 'credits/image', source: MAGNIFIC, checkedAt: CHECKED },
  imageRelax: {
    value: 0,
    unit: 'credits/image',
    source: MAGNIFIC_FREE,
    checkedAt: CHECKED,
    note: 'Relax (on-site) only; Nano Banana 2 1K on Plus',
  },
  kling25_720p: { value: 28, unit: 'credits/second', source: MAGNIFIC, checkedAt: CHECKED },
  kling25_1080p: { value: 65, unit: 'credits/second', source: MAGNIFIC, checkedAt: CHECKED },
  kling25Relax: {
    value: 0,
    unit: 'credits/second',
    source: MAGNIFIC_FREE,
    checkedAt: CHECKED,
    note: 'Relax (on-site) only; Kling 2.5 720p on Plus, start frame only',
  },
  elevenLabsV4: { value: 26, unit: 'credits/185 chars', source: MAGNIFIC, checkedAt: CHECKED },
} as const satisfies Record<string, Price>;

/** Lip-sync credits per 10 s of video (video_speak estimate). 5 s is assumed linear (unverified). */
export const LIPSYNC_CREDITS_PER_10S: Record<string, Price> = {
  latentsync: { value: 50, unit: 'credits/10s', source: MAGNIFIC, checkedAt: CHECKED },
  'veed-sync-2-v2v': { value: 1400, unit: 'credits/10s', source: MAGNIFIC, checkedAt: CHECKED },
  omnihuman: { value: 1800, unit: 'credits/10s', source: MAGNIFIC, checkedAt: CHECKED },
  'veed-fabric-1.0': { value: 2600, unit: 'credits/10s', source: MAGNIFIC, checkedAt: CHECKED },
  'lipsync-2.0': { value: 4000, unit: 'credits/10s', source: MAGNIFIC, checkedAt: CHECKED },
};

/**
 * Gemini TTS, standard tier, USD per 1M tokens, until 2026-12-31 (both double on 2027-01-01).
 * Audio output = 25 tokens per second.
 */
export const GEMINI_TTS: Record<string, { inPerM: number; outPerM: number; inPerM2027: number; outPerM2027: number }> = {
  'gemini-3.8-flash-tts': { inPerM: 0.5, outPerM: 9.0, inPerM2027: 1.0, outPerM2027: 18.0 },
  'gemini-3.8-flash-lite-tts': { inPerM: 0.5, outPerM: 6.0, inPerM2027: 1.0, outPerM2027: 12.0 },
};
export const GEMINI_PRICE_SOURCE = { source: GEMINI, checkedAt: CHECKED, doublesOn: '2027-01-01' };
export const GEMINI_AUDIO_TOKENS_PER_SEC = 25;

/**
 * Magnific MCP pipeline (DECISIONS 2026-12-12 late evening). Values from the first real test (one 6 s shot, credits
 * returned by the tools): image 50 (Flux 1.1; Nano Banana 2 Lite since 2026-12-13: 60, simulate_cost), Veo 3.1 Lite 720p 240 for 6 s, voice 18, SFX 30 for 6 s, lip-sync 30 for 6 s.
 * Voice is billed per character (~0.2 with tags); the estimate uses 0.25 to stay on the safe side.
 */
const MCP_TEST = 'Magnific MCP first real test 2026-12-12 (docs/assets/mcp-test, DECISIONS)';
export const MCP_PRICES = {
  imageNanoBanana2Lite: { value: 60, unit: 'credits/image', source: 'Magnific MCP simulate_cost 2026-12-13 (imagen-nano-banana-2-lite, with or without references)', checkedAt: '2026-12-13' },
  videoVeo31Lite720p: { value: 40, unit: 'credits/second', source: MCP_TEST, checkedAt: CHECKED, note: '8 s = 320' },
  voiceElevenV4: { value: 0.25, unit: 'credits/character (estimate)', source: MCP_TEST, checkedAt: CHECKED, note: 'measured ~0.2' },
  sfx: { value: 5, unit: 'credits/second', source: MCP_TEST, checkedAt: CHECKED },
  lipsyncLatentsync: { value: 5, unit: 'credits/second', source: MCP_TEST, checkedAt: CHECKED },
} as const satisfies Record<string, Price>;

/** Romanian speech rate used for line-length rules and TTS estimates (PLAN section 8). */
export const WORDS_PER_SEC_RO = 2.4;
