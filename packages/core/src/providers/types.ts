import type { z } from 'zod';
import type { StyleBible } from '../screenplay/schema';
import type { ShotKind } from '../state/shot';

/** Provider interfaces (PLAN section 6). Phase 1 only uses the mock step executor; adapters come later. */

export type Cost = { credits: number; usdMicros: number };
export type JobRef = { provider: string; remoteRef: string };
export type JobState =
  | { state: 'running' }
  | { state: 'done'; assetUrl?: string; localPath?: string; credits?: number; creditsVerified?: boolean }
  | { state: 'failed'; reason: string; credits?: number; creditsVerified?: boolean };

export class RateLimitError extends Error {
  retryAfterSec?: number;
  constructor(msg: string, retryAfterSec?: number) {
    super(msg);
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

/** `mcp_auth`: the Magnific MCP login (OAuth in the CLI) expired; `mcp_credits`: Magnific has too few credits. */
export type NeedsHumanReason = 'login' | 'captcha' | 'verification' | 'extension' | 'mcp_auth' | 'mcp_credits' | 'mcp_violation' | 'unknown';
export class NeedsHumanError extends Error {
  constructor(
    public reason: NeedsHumanReason,
    msg: string,
  ) {
    super(msg);
    this.name = 'NeedsHumanError';
  }
}

/** A failure that must not be retried automatically (the shot goes to FAILED; the user can press Retry). */
export class PermanentStepError extends Error {
  constructor(
    msg: string,
    /** Optional machine-readable reason (stored in the step's outputMeta.errorCode; the UI translates it). */
    public readonly code?: string,
  ) {
    super(msg);
    this.name = 'PermanentStepError';
  }
}

/**
 * The step stopped on purpose before its next call (user pause, global pause) or was aborted (cancel, delete, stop).
 * Not a failure: the runner puts the step back to PENDING without counting a failure; checkpoints are kept.
 */
export class StepInterruptedError extends Error {
  constructor(msg = 'The step was interrupted and will continue from its last checkpoint.') {
    super(msg);
    this.name = 'StepInterruptedError';
  }
}

export type LlmUsage = {
  inputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  model?: string;
};

/** One `claude` invocation (or mock call), as stored in `llm_calls` (never prompt text). */
export type LlmCallRecord = {
  purpose: string;
  /** 1-based invocation number for this purpose within the step run (1 = first call, 2-3 = repairs). */
  attempt: number;
  model: string | null;
  usage: LlmUsage;
  durationMs: number;
  ok: boolean;
  /** Error code + up to 300 chars of detail. */
  error: string | null;
  /** False for invocations that must not use up the repair budget (limit, login, abort). */
  countsAgainstBudget: boolean;
};

export type LlmRequest<T> = {
  purpose: string;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  model?: string;
  timeoutMs?: number;
  /** Rule check after the schema parse; errors are sent back in a repair call. */
  validate?: (data: T) => string[];
  /** Total invocations allowed for this request (first call + repairs). Default 3. */
  maxInvocations?: number;
  signal?: AbortSignal;
  /** Where raw result envelopes are stored (no prompt text). */
  logDir?: string;
  onCall?: (rec: LlmCallRecord) => void;
  /**
   * Called synchronously right before every process launch (first call and each repair). It must persist the launch
   * before returning, so a restart mid-call cannot start the same call again uncounted; it may throw to refuse the
   * launch (cap reached, user pause).
   */
  beforeLaunch?: (attempt: number) => void;
};

export interface LLMProvider {
  /** Provider id (`claude-cli`, `mock`). */
  readonly id: string;
  /** True when the output comes from a model and must be normalised (ids, forbidden fields); false for fixtures. */
  readonly normalises: boolean;
  /** Free login check before the first call of a step; throws NeedsHumanError('login') when logged out. */
  checkLogin?(signal?: AbortSignal): Promise<void>;
  generateJson<T>(req: LlmRequest<T>): Promise<{ data: T; usage: LlmUsage }>;
}

export interface QAProvider {
  reviewShot(req: { framePaths: string[]; styleBible: StyleBible; framePrompt: string; shotKind: ShotKind }): Promise<{
    pass: boolean;
    score: number;
    issues: string[];
    fixSuggestion?: string;
  }>;
}

/**
 * Hooks of a remote call (Magnific MCP): `beforeLaunch` persists the launch before the process starts (a cap may throw),
 * `signal` stops waiting, `logDir` keeps the raw envelopes. Mock providers ignore them.
 */
export type RemoteHooks = {
  beforeLaunch?: () => void;
  signal?: AbortSignal;
  logDir?: string;
  onCall?: (rec: LlmCallRecord) => void;
  /** Books credits on the step (calls of a killed launch that nobody asked for). */
  onCharge?: (credits: number) => void;
  /** A launch broke its allowance (the film is paused for the admin). */
  onViolation?: (reason: string) => void;
};
/**
 * A submitted remote job; `credits` = what the provider reported at submit time (if anything); `creditsVerified` =
 * that number was read from the tool's own answer (not from a model's summary).
 */
export type SubmittedJob = JobRef & { credits?: number; creditsVerified?: boolean };

export type ImageRequest = {
  prompt: string;
  aspect: '16:9' | '9:16' | '2:3';
  resolution: string;
  referencePaths: string[];
  outPath: string;
  /** Remote ids sent as `image` references (Magnific creation ids of the character images, in prompt order). */
  imageRefs?: string[];
};
export interface ImageProvider {
  readonly supportsReferences: boolean;
  estimate(req: ImageRequest): Cost;
  submit(req: ImageRequest, hooks?: RemoteHooks): Promise<SubmittedJob>;
  poll(ref: JobRef, hooks?: RemoteHooks): Promise<JobState>;
  collect(ref: JobRef, outPath: string): Promise<{ path: string; width: number; height: number }>;
}

export type VideoRequest = {
  startFramePath: string;
  /** Remote id of the start frame (Magnific creation id), when the provider generates from it directly. */
  startFrameRef?: string;
  aspect?: '16:9' | '9:16';
  endFramePath?: string;
  motionPrompt: string;
  durationSec: number;
  resolution: '720p' | '1080p';
};
export interface VideoProvider {
  readonly durationsSec: readonly number[];
  readonly supportsEndFrame: boolean;
  estimate(req: VideoRequest): Cost;
  submit(req: VideoRequest, hooks?: RemoteHooks): Promise<SubmittedJob>;
  poll(ref: JobRef, hooks?: RemoteHooks): Promise<JobState>;
  collect(ref: JobRef, outPath: string): Promise<{ path: string; durationMs: number }>;
}

export type VoiceRequest = { text: string; language: string; voiceId: string; style?: string; outPath: string };

/** Sound effects / ambience for one shot (Magnific `audio_sfx_generate`: prompt <= 450 chars, 1-30 s). */
export type SfxRequest = { prompt: string; durationSec: number };
export interface SfxProvider {
  estimate(req: SfxRequest): Cost;
  submit(req: SfxRequest, hooks?: RemoteHooks): Promise<SubmittedJob>;
  poll(ref: JobRef, hooks?: RemoteHooks): Promise<JobState>;
  collect(ref: JobRef, outPath: string): Promise<{ path: string; durationMs: number }>;
}
export interface VoiceProvider {
  estimate(req: VoiceRequest): Cost;
  synthesize(req: VoiceRequest): Promise<{ path: string; durationMs: number; cost: Cost }>;
  listVoices(language: string): Promise<{ id: string; label: string; gender?: string }[]>;
}

export type LipSyncRequest = {
  videoPath: string;
  audioPath: string;
  durationSec: number;
  /** Remote ids (Magnific creation ids) of the clip and the voice, when the provider works on them directly. */
  videoRef?: string;
  audioRef?: string;
};
export interface LipSyncProvider {
  readonly maxSourceSec: number;
  estimate(req: LipSyncRequest): Cost;
  submit(req: LipSyncRequest, hooks?: RemoteHooks): Promise<SubmittedJob>;
  poll(ref: JobRef, hooks?: RemoteHooks): Promise<JobState>;
  collect(ref: JobRef, outPath: string): Promise<{ path: string; durationMs: number }>;
}

export type MusicRequest = { mood: string; intensity: number; durationSec: number };
export interface MusicProvider {
  estimate(req: MusicRequest): Cost;
  generate(req: MusicRequest): Promise<{ path: string; durationMs: number; cost: Cost }>;
}
