import type { Env } from '../env';
import type { Episode } from '../db/repos/episodes';
import type { Shot } from '../db/repos/shots';
import type { Step } from '../db/repos/steps';
import type { StepName } from '../state/step';
import { ClaudeCliLLMProvider } from './claude-cli/provider';
import type { Spawner } from './claude-cli/spawner';
import type { MediaKit } from '../media/ffmpeg';
import { createMockExecutor } from './mock/executor';
import { McpCli } from './magnific-mcp/cli';
import { createMagnificMcpExecutor } from './magnific-mcp/executor';
import type { Fetcher } from './magnific-mcp/fetcher';
import type { MediaProfile } from '../media/profile';
import { usesMagnificMcp } from '../quality';
import { createFfmpegMockExecutor } from './mock/media';
import { runScreenplayStep } from './screenplay-step';
import type { Cost, LlmCallRecord, LLMProvider } from './types';

export type StepContext = {
  episode: Episode;
  shot: Shot | null;
  step: Step;
  priorFailures: number;
  /** Absolute folder of the episode (data/episodes/<id>); the SCREENPLAY step writes screenplay.json there. */
  episodeDir: string;
  /** Absolute folder of the shot (`chunk_<n>/shot_<id>/`) for shot steps. */
  shotDir?: string;
  /** 1-based position of the shot in the episode (chunk order, then shot order). */
  seq?: number;
  /** Aborted on cancel, delete, runner stop: the step stops at once (a running `claude` is killed). */
  signal?: AbortSignal;
  /** True when the episode was paused: a multi-call step stops before its next call. */
  shouldStop?: () => boolean;
  onProgress?: (p: { done: number; total: number }) => void;
  onLlmCall?: (rec: LlmCallRecord) => void;
  /**
   * Remote steps (Magnific MCP): writes `remote_ref` and/or merges keys into the step's output_meta at once (before the
   * next launch); returns the fresh row.
   */
  checkpoint?: (patch: { remoteRef?: string | null; meta?: Record<string, unknown> }) => Step;
  /**
   * Credits a provider reported as charged: recorded at once (step, episode spend, day ledger). Negative = a booked
   * estimate corrected down to the price the tool itself reported.
   */
  onCharge?: (credits: number) => void;
  /** A `claude -p` launch of this step broke its allowance and was killed: the episode is paused for the admin. */
  onViolation?: (reason: string) => void;
  /** Remote ids (creation ids) of this shot's DONE steps, by step name (latest attempt). */
  refs?: Partial<Record<StepName, string>>;
  /** Remote ids of the episode's DONE character images (REF_IMAGE), by character id. */
  charRefs?: Record<string, string>;
  /** Substitute MIX of a failed shot: an image already paid for (previous good start frame or a character image). */
  fallbackImage?: string;
};
/** `subject` of the MIX step that renders the free substitute of a shot that failed for good (runner.ts). */
export const FALLBACK_SUBJECT = 'fallback';

/** `credits` / `usdMicros`: charges NOT already reported through `onCharge` (added on top). */
export type StepResult = Cost & { outputPath?: string; outputMeta?: Record<string, unknown> };

/** What the runner calls to execute one step. */
export interface StepExecutor {
  readonly provider: string;
  /** True when shot steps write media files (ffmpeg mock, real providers); the runner then builds the HLS playlist. */
  readonly rendersMedia?: boolean;
  /**
   * Parallel pipeline (DECISIONS "paralelism maxim"): START_FRAME and SFX start as soon as the shot exists (they do not
   * wait for VOICE/TIMING), character images (REF_IMAGE) run first and gate the start frames, SFX feeds MIX.
   */
  readonly parallel?: boolean;
  estimate(ctx: { episode: Episode; shot: Shot | null; step: Pick<Step, 'step'> }): Cost;
  run(ctx: StepContext): Promise<StepResult>;
}

export class ProviderNotAvailableError extends Error {}

/**
 * Builds the step executor from the resolved providers (PLAN-NEXT B6):
 * - mock: everything mock (env.ts enforces it); SCREENPLAY runs the engine on the fixture LLM.
 * - hybrid: SCREENPLAY runs the engine on `claude -p` (`LLM_PROVIDER=claude-cli`); all media steps stay mock; QA stays
 *   mock in every mode until Phase 5 (QA_PROVIDER is ignored, no `claude` is started for QA).
 * - `anthropic-api` and every non-mock media provider are refused (not implemented).
 */
export function buildExecutor(
  env: Env,
  opts: { spawner?: Spawner; kit?: MediaKit; fetcher?: Fetcher; profile?: MediaProfile; batchWindowMs?: number; backoffMs?: number } = {},
): StepExecutor {
  const p = env.providers;
  const media = { image: p.image, video: p.video, voice: p.voice, lipsync: p.lipsync, music: p.music, sfx: p.sfx };
  const nonMockMedia = Object.entries(media).filter(([, v]) => v !== 'mock');
  if (env.PROVIDER_MODE === 'mock' && (nonMockMedia.length > 0 || p.llm !== 'mock' || p.qa !== 'mock')) {
    throw new ProviderNotAvailableError('mock mode resolved a non-mock provider');
  }
  if (usesMagnificMcp(env)) {
    // Live pipeline (DECISIONS 2026-12-12 late evening): claude-cli screenplay + Magnific MCP media + ffmpeg MIX.
    if (p.llm !== 'claude-cli') throw new ProviderNotAvailableError('The Magnific MCP pipeline needs LLM_PROVIDER=claude-cli.');
    if (!opts.kit) throw new ProviderNotAvailableError('The Magnific MCP pipeline needs the ffmpeg media kit.');
    const llm: LLMProvider = new ClaudeCliLLMProvider({ env, spawner: opts.spawner });
    const models = { bible: env.LLM_MODEL, chunks: env.LLM_MODEL_CHUNKS, trailer: env.SCREENPLAY_MODEL };
    return createMagnificMcpExecutor({
      env,
      kit: opts.kit,
      cli: new McpCli({ env, spawner: opts.spawner }),
      fetcher: opts.fetcher,
      profile: opts.profile,
      batchWindowMs: opts.batchWindowMs,
      backoffMs: opts.backoffMs,
      screenplay: (ctx) => runScreenplayStep(ctx, llm, models),
    });
  }
  if (nonMockMedia.length > 0) {
    throw new ProviderNotAvailableError(
      `Not implemented: ${nonMockMedia.map(([k, v]) => `${k}=${v}`).join(', ')}. Live mode needs IMAGE/VIDEO/VOICE/LIPSYNC/SFX_PROVIDER=magnific-mcp (and MUSIC_PROVIDER=mock); otherwise use PROVIDER_MODE=mock or hybrid.`,
    );
  }
  if (p.llm === 'anthropic-api') {
    throw new ProviderNotAvailableError('LLM_PROVIDER=anthropic-api is not implemented. Use claude-cli (hybrid) or mock.');
  }
  // Media files only when a MediaKit is passed (the server entry does; tests default to the file-less mock).
  if (p.llm === 'mock') return opts.kit ? createFfmpegMockExecutor(opts.kit, env) : createMockExecutor(env.MOCK_STEP_MS);
  const llm: LLMProvider = new ClaudeCliLLMProvider({ env, spawner: opts.spawner });
  const models = { bible: env.LLM_MODEL, chunks: env.LLM_MODEL_CHUNKS, trailer: env.SCREENPLAY_MODEL };
  const screenplay = (ctx: StepContext) => runScreenplayStep(ctx, llm, models);
  if (opts.kit) return { ...createFfmpegMockExecutor(opts.kit, env, { screenplay }), provider: 'claude-cli+mock' };
  const mock = createMockExecutor(env.MOCK_STEP_MS);
  return {
    provider: 'claude-cli+mock',
    estimate: mock.estimate,
    run: (ctx) => (ctx.step.step === 'SCREENPLAY' ? screenplay(ctx) : mock.run(ctx)),
  };
}
