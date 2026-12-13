import type { QualityProfile } from '../quality';
import type { Screenplay, ShotSpec } from '../screenplay/schema';
import type { StepName } from '../state/step';
import { clipSecondsFor } from '../media/timing';
import {
  GEMINI_AUDIO_TOKENS_PER_SEC,
  GEMINI_TTS,
  LIPSYNC_CREDITS_PER_10S,
  MCP_PRICES,
  PRICES,
  WORDS_PER_SEC_RO,
} from './prices';

export type Cost = { credits: number; usdMicros: number };

export type EstimateLine = {
  step: 'REF_IMAGE' | 'START_FRAME' | 'END_FRAME' | 'VIDEO' | 'VOICE' | 'SFX' | 'LIPSYNC';
  /** Values the UI puts into the translated line label (`estimate.line.<step>`). */
  params: Record<string, string | number>;
  count: number;
  credits: number;
  usdMicros: number;
  /** True when the line is free only because of Relax (on-site free generations). */
  freeInRelax: boolean;
};

export type EstimateAssumption =
  | 'mock'
  | 'relax_free'
  | 'no_relax'
  | 'lipsync_costs'
  | 'gemini_usd'
  | 'worst_case_qa'
  | 'voice_not_redone'
  | 'magnific_mcp'
  | 'mcp_worst_case'
  | 'clip_from_voice';

export type Estimate = {
  lines: EstimateLine[];
  total: Cost;
  /** With QA retries: every step the QA loop repeats (images, video, lip-sync) x3 per shot. */
  worstCase: Cost;
  /** Assumption ids; the UI translates them (`estimate.assumption.<id>`). */
  assumptions: EstimateAssumption[];
  /** True when computed for a mock run (no real provider is called). */
  mock: boolean;
};

/** Steps that a QA failure repeats (shot goes back to IMAGES and walks VIDEO and LIPSYNC again). */
export const QA_REPEATED_STEPS = ['START_FRAME', 'END_FRAME', 'VIDEO', 'LIPSYNC'] as const;
export const QA_MAX_RUNS = 3;

function words(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function spokenText(shot: ShotSpec): string {
  if (shot.kind === 'dialogue') return shot.dialogue.map((d) => d.line).join(' ');
  if (shot.kind === 'narration') return shot.narration ?? '';
  return '';
}

const ZERO: Cost = { credits: 0, usdMicros: 0 };

/**
 * Magnific MCP pipeline (DECISIONS 2026-12-12 late evening): one start frame, a Veo clip of the shot length, a voice
 * per voiced shot (characters), SFX for every shot, lip-sync for dialogue. `finalSec` (after TIMING) wins over the
 * screenplay length; legacy 5/10 s lengths map to the clip the model makes (6/8 s).
 */
export function mcpStepEstimate(step: StepName, shot: ShotSpec | null, finalSec?: number | null): Cost {
  const sec = finalSec ?? (shot ? clipSecondsFor(shot.durationSec) : 0);
  switch (step) {
    case 'REF_IMAGE':
    case 'START_FRAME':
      return { credits: MCP_PRICES.imageNanoBanana2Lite.value, usdMicros: 0 };
    case 'VIDEO':
      return shot ? { credits: sec * MCP_PRICES.videoVeo31Lite720p.value, usdMicros: 0 } : ZERO;
    case 'VOICE': {
      if (!shot || shot.kind === 'silent') return ZERO;
      return { credits: Math.ceil(spokenText(shot).length * MCP_PRICES.voiceElevenV4.value), usdMicros: 0 };
    }
    case 'SFX':
      // SFX starts before TIMING: voiced shots buy the longest clip (8 s), silent shots their own length.
      return shot ? { credits: (shot.kind === 'silent' ? sec : 8) * MCP_PRICES.sfx.value, usdMicros: 0 } : ZERO;
    case 'LIPSYNC':
      return shot && shot.kind === 'dialogue' ? { credits: sec * MCP_PRICES.lipsyncLatentsync.value, usdMicros: 0 } : ZERO;
    default:
      return ZERO;
  }
}

/** Estimated cost of one step (PLAN section 11 price table). Used by the episode estimate and the run-time gate. */
export function stepEstimate(step: StepName, shot: ShotSpec | null, q: QualityProfile, finalSec?: number | null): Cost {
  if (q.pipeline === 'magnific-mcp') return mcpStepEstimate(step, shot, finalSec);
  const imagePrice = q.relax ? PRICES.imageRelax.value : PRICES.imageNanoBanana2_1k.value;
  switch (step) {
    case 'REF_IMAGE':
    case 'START_FRAME':
      return { credits: imagePrice, usdMicros: 0 };
    case 'END_FRAME':
      return q.endFrame ? { credits: imagePrice, usdMicros: 0 } : ZERO;
    case 'VIDEO': {
      if (!shot) return ZERO;
      const perSec = q.relax
        ? PRICES.kling25Relax.value
        : q.videoResolution === '1080p'
          ? PRICES.kling25_1080p.value
          : PRICES.kling25_720p.value;
      return { credits: shot.durationSec * perSec, usdMicros: 0 };
    }
    case 'VOICE': {
      if (!shot || shot.kind === 'silent') return ZERO;
      const text = spokenText(shot);
      if (q.voiceProvider === 'magnific-elevenlabs') {
        return { credits: Math.ceil(text.length / 185) * PRICES.elevenLabsV4.value, usdMicros: 0 };
      }
      const tts = GEMINI_TTS[q.voiceModel] ?? GEMINI_TTS['gemini-3.8-flash-lite-tts']!;
      const outTokens = (words(text) / WORDS_PER_SEC_RO) * GEMINI_AUDIO_TOKENS_PER_SEC;
      const inTokens = Math.ceil(text.length / 4) + 50;
      return { credits: 0, usdMicros: Math.ceil(outTokens * tts.outPerM + inTokens * tts.inPerM) }; // $/1M = micro-$/token
    }
    case 'LIPSYNC': {
      if (!shot || shot.kind !== 'dialogue') return ZERO;
      const price = LIPSYNC_CREDITS_PER_10S[q.lipsyncModel] ?? LIPSYNC_CREDITS_PER_10S.latentsync!;
      return { credits: Math.ceil((price.value * shot.durationSec) / 10), usdMicros: 0 };
    }
    default:
      return ZERO;
  }
}

const add = (a: Cost, b: Cost): Cost => ({ credits: a.credits + b.credits, usdMicros: a.usdMicros + b.usdMicros });
const MCP_STEPS = ['START_FRAME', 'VIDEO', 'VOICE', 'SFX', 'LIPSYNC'] as const;

/**
 * Magnific MCP estimate. Worst case: every clip at 8 s (TIMING may lengthen a voiced shot) and every paid step charged
 * twice (an automatic retry after a charged failure). QA is a pass-through in live mode, so it repeats nothing.
 */
function mcpEstimate(screenplay: Screenplay): Estimate {
  const shots = screenplay.chunks.flatMap((c) => c.shots);
  const lines: EstimateLine[] = [];
  const refs = screenplay.characters.length;
  lines.push({ step: 'REF_IMAGE', params: {}, count: refs, credits: refs * MCP_PRICES.imageNanoBanana2Lite.value, usdMicros: 0, freeInRelax: false });
  for (const step of MCP_STEPS) {
    const list = shots.filter((s) => (step === 'VOICE' ? s.kind !== 'silent' : step === 'LIPSYNC' ? s.kind === 'dialogue' : true));
    const cost = list.reduce<Cost>((t, s) => add(t, mcpStepEstimate(step, s)), ZERO);
    const params: Record<string, string | number> =
      step === 'VIDEO'
        ? { model: 'Veo 3.1 Lite', resolution: '720p', seconds: list.reduce((t, s) => t + clipSecondsFor(s.durationSec), 0) }
        : step === 'VOICE'
          ? { model: 'ElevenLabs v4 (Magnific)' }
          : step === 'LIPSYNC'
            ? { model: 'latentsync' }
            : {};
    lines.push({ step, params, count: list.length, ...cost, freeInRelax: false });
  }
  const total = lines.reduce<Cost>((t, l) => add(t, l), ZERO);
  const worstOnce = shots.reduce<Cost>(
    (t, s) => MCP_STEPS.reduce<Cost>((u, step) => add(u, mcpStepEstimate(step, s, 8)), t),
    ZERO,
  );
  const worstCase = { credits: 2 * (worstOnce.credits + refs * MCP_PRICES.imageNanoBanana2Lite.value), usdMicros: 0 };
  return { lines, total, worstCase, assumptions: ['magnific_mcp', 'clip_from_voice', 'mcp_worst_case'], mock: false };
}

/**
 * Credit range of a film of `targetSec` on the Magnific MCP pipeline, before any screenplay exists (wizard/home).
 * Low: 8 s shots, no dialogue (narration on a third of them). High: 4 s shots, all dialogue (lip-sync everywhere).
 */
export function mcpFilmRange(targetSec: number): { low: number; high: number } {
  const p = MCP_PRICES;
  const voiceChars = (sec: number) => Math.ceil(sec * WORDS_PER_SEC_RO * 6.5 * p.voiceElevenV4.value);
  const low = (Math.ceil(targetSec / 8) + 1) * p.imageNanoBanana2Lite.value + targetSec * (p.videoVeo31Lite720p.value + p.sfx.value) + voiceChars(targetSec / 3);
  const high =
    (Math.ceil(targetSec / 4) + 3) * p.imageNanoBanana2Lite.value +
    targetSec * (p.videoVeo31Lite720p.value + p.sfx.value + p.lipsyncLatentsync.value) +
    voiceChars(targetSec);
  return { low, high };
}

/** Per-step and total cost of a screenplay for a quality profile (PLAN section 11). */
export function estimate(screenplay: Screenplay, q: QualityProfile, opts: { mock?: boolean } = {}): Estimate {
  if (q.pipeline === 'magnific-mcp') return mcpEstimate(screenplay);
  const shots = screenplay.chunks.flatMap((c) => c.shots);
  const relax = q.relax;
  const sum = (step: StepName, list: (ShotSpec | null)[]) =>
    list.reduce<Cost>((t, s) => {
      const c = stepEstimate(step, s, q);
      return { credits: t.credits + c.credits, usdMicros: t.usdMicros + c.usdMicros };
    }, ZERO);

  const lines: EstimateLine[] = [];
  const refs = screenplay.characters.map(() => null);
  lines.push({ step: 'REF_IMAGE', params: {}, count: refs.length, ...sum('REF_IMAGE', refs), freeInRelax: relax });
  lines.push({ step: 'START_FRAME', params: {}, count: shots.length, ...sum('START_FRAME', shots), freeInRelax: relax });
  if (q.endFrame) {
    lines.push({ step: 'END_FRAME', params: {}, count: shots.length, ...sum('END_FRAME', shots), freeInRelax: relax });
  }
  const videoSec = shots.reduce((t, s) => t + s.durationSec, 0);
  lines.push({
    step: 'VIDEO',
    params: { model: q.videoModel, resolution: q.videoResolution, seconds: videoSec },
    count: shots.length,
    ...sum('VIDEO', shots),
    freeInRelax: relax,
  });
  const spoken = shots.filter((s) => s.kind !== 'silent');
  lines.push({
    step: 'VOICE',
    params: { model: q.voiceProvider === 'magnific-elevenlabs' ? 'ElevenLabs (Magnific)' : q.voiceModel },
    count: spoken.length,
    ...sum('VOICE', spoken),
    freeInRelax: false,
  });
  const dialogue = shots.filter((s) => s.kind === 'dialogue');
  lines.push({
    step: 'LIPSYNC',
    params: { model: q.lipsyncModel },
    count: dialogue.length,
    ...sum('LIPSYNC', dialogue),
    freeInRelax: false,
  });

  const total = lines.reduce<Cost>(
    (t, l) => ({ credits: t.credits + l.credits, usdMicros: t.usdMicros + l.usdMicros }),
    ZERO,
  );
  const repeated = lines
    .filter((l) => (QA_REPEATED_STEPS as readonly string[]).includes(l.step))
    .reduce<Cost>((t, l) => ({ credits: t.credits + l.credits, usdMicros: t.usdMicros + l.usdMicros }), ZERO);
  const worstCase = {
    credits: total.credits + (QA_MAX_RUNS - 1) * repeated.credits,
    usdMicros: total.usdMicros + (QA_MAX_RUNS - 1) * repeated.usdMicros,
  };

  const assumptions: EstimateAssumption[] = [
    relax ? 'relax_free' : 'no_relax',
    'lipsync_costs',
    'gemini_usd',
    'worst_case_qa',
    'voice_not_redone',
  ];
  if (opts.mock) assumptions.unshift('mock');
  return { lines, total, worstCase, assumptions, mock: opts.mock ?? false };
}
