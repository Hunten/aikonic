import { MCP_PRICES } from '../../cost/prices';
import {
  NeedsHumanError,
  PermanentStepError,
  type Cost,
  type ImageProvider,
  type ImageRequest,
  type JobRef,
  type JobState,
  type LipSyncProvider,
  type LipSyncRequest,
  type RemoteHooks,
  type SfxProvider,
  type SfxRequest,
  type SubmittedJob,
  type VideoProvider,
  type VideoRequest,
  type VoiceProvider,
  type VoiceRequest,
} from '../types';
import type { McpErrorKind, SubmitBatcher, WaitPool } from './batch';
import type { Fetcher } from './fetcher';
import { imageArgs, lipsyncArgs, sfxArgs, TOOL, VOICES, videoArgs, voiceArgs, type McpOp } from './tools';

/**
 * Magnific MCP providers behind the interfaces of `providers/types.ts`. `submit` goes through the shared batcher (one
 * launch for several tools), `poll` through the shared wait pool (`creations_wait` on up to 8 ids), `collect` downloads
 * the result with the injected fetcher. `ref.remoteRef` is the Magnific creation id.
 */

export const PROVIDER_ID = 'magnific-mcp';

/** A Magnific error the model reported, mapped to what the runner does with it. */
export function mcpError(kind: McpErrorKind, reason: string, phase: 'submit' | 'wait'): Error {
  const detail = reason.trim().slice(0, 300) || 'no detail';
  if (kind === 'auth') {
    return new NeedsHumanError(
      'mcp_auth',
      `The Magnific MCP login is needed again (${detail}). Fix: run \`claude\` in a terminal, type /mcp, authenticate "magnific", then resume.`,
    );
  }
  if (kind === 'credits') return new NeedsHumanError('mcp_credits', `Magnific reports too few credits (${detail}).`);
  if (kind === 'invalid') return new PermanentStepError(`Magnific refused the request (${phase}): ${detail}`, 'mcp_invalid');
  return new Error(`Magnific ${phase} failed: ${detail}`);
}

export type McpDeps = { batcher: SubmitBatcher; waiter: WaitPool; fetcher: Fetcher };

/** A finished creation came back without a usable download URL: wait/get it again by its id (never resubmit). */
export class McpNoUrlError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'McpNoUrlError';
  }
}

abstract class McpProvider<Req> {
  private readonly urls = new Map<string, string>();
  constructor(
    protected readonly d: McpDeps,
    private readonly op: McpOp,
  ) {}
  protected abstract args(req: Req): Record<string, unknown>;

  /** One generate tool call inside a batched launch. The step key keeps answers apart. */
  async submitKeyed(key: string, req: Req, hooks: RemoteHooks = {}): Promise<SubmittedJob> {
    // The batcher resolves only when the tool accepted the call AND a creation id was verified in its answer; every
    // other outcome arrives as an error (tool error = nothing created; unknown = never resubmitted automatically).
    const r = await this.d.batcher.submit({
      key,
      tool: TOOL[this.op],
      args: this.args(req),
      beforeLaunch: hooks.beforeLaunch ?? (() => {}),
      signal: hooks.signal,
      logDir: hooks.logDir,
      onCall: hooks.onCall,
      onCharge: hooks.onCharge,
      onViolation: hooks.onViolation,
    });
    return { provider: PROVIDER_ID, remoteRef: r.creationId, credits: r.credits, creditsVerified: r.creditsVerified };
  }

  submit(req: Req, hooks?: RemoteHooks): Promise<SubmittedJob> {
    return this.submitKeyed(`${this.op}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, req, hooks);
  }

  async poll(ref: JobRef, hooks: RemoteHooks = {}): Promise<JobState> {
    const r = await this.d.waiter.wait({
      id: ref.remoteRef,
      beforeLaunch: hooks.beforeLaunch ?? (() => {}),
      signal: hooks.signal,
      logDir: hooks.logDir,
      onCall: hooks.onCall,
      onCharge: hooks.onCharge,
      onViolation: hooks.onViolation,
    });
    if (r.state === 'done') {
      // REVIEW-PIPELINE item 3: a finished creation without a (verified) URL is never a failed one: keep its id and
      // ask for it again; it is never bought twice.
      if (!r.url) throw new McpNoUrlError(`The creation ${ref.remoteRef} is finished but no download URL came back; it is asked for again.`);
      this.urls.set(ref.remoteRef, r.url);
      return { state: 'done', assetUrl: r.url, credits: r.credits, creditsVerified: r.creditsVerified };
    }
    if (r.errorKind === 'auth' || r.errorKind === 'credits') throw mcpError(r.errorKind, r.reason, 'wait');
    if (!r.creationFailed) {
      // The wait call failed, not the creation: keep its id and wait again (never buy it twice).
      throw new Error(`Waiting on Magnific failed (${(r.reason || 'no detail').slice(0, 200)}); the creation is waited on again.`);
    }
    return { state: 'failed', reason: r.reason || 'Magnific reported a failed creation.', credits: r.credits, creditsVerified: r.creditsVerified };
  }

  /** Downloads the result of `ref` (the URL from the last successful poll) to `outPath`. */
  async download(ref: JobRef, outPath: string, signal?: AbortSignal): Promise<string> {
    const url = this.urls.get(ref.remoteRef);
    if (!url) throw new Error('No download URL for this creation yet (poll it first).');
    await this.d.fetcher(url, outPath, signal);
    return outPath;
  }
}

export class McpImageProvider extends McpProvider<ImageRequest> implements ImageProvider {
  readonly supportsReferences = true;
  constructor(d: McpDeps) {
    super(d, 'image');
  }
  protected args(req: ImageRequest) {
    return imageArgs(req.prompt, req.aspect, req.imageRefs);
  }
  estimate(): Cost {
    return { credits: MCP_PRICES.imageNanoBanana2Lite.value, usdMicros: 0 };
  }
  async collect(ref: JobRef, outPath: string) {
    await this.download(ref, outPath);
    return { path: outPath, width: 0, height: 0 };
  }
}

export class McpVideoProvider extends McpProvider<VideoRequest> implements VideoProvider {
  readonly durationsSec = [4, 6, 8] as const;
  readonly supportsEndFrame = false;
  constructor(d: McpDeps) {
    super(d, 'video');
  }
  protected args(req: VideoRequest) {
    if (!req.startFrameRef) throw new PermanentStepError('The video needs the start frame creation id.');
    return videoArgs(req.motionPrompt, req.durationSec, req.startFrameRef, req.aspect ?? '16:9');
  }
  estimate(req: VideoRequest): Cost {
    return { credits: req.durationSec * MCP_PRICES.videoVeo31Lite720p.value, usdMicros: 0 };
  }
  async collect(ref: JobRef, outPath: string) {
    await this.download(ref, outPath);
    return { path: outPath, durationMs: 0 };
  }
}

export type McpVoiceRequest = VoiceRequest & { voiceNumber: number };
export class McpVoiceProvider extends McpProvider<McpVoiceRequest> implements VoiceProvider {
  constructor(d: McpDeps) {
    super(d, 'voice');
  }
  protected args(req: McpVoiceRequest) {
    return voiceArgs(req.text, req.voiceNumber);
  }
  estimate(req: VoiceRequest): Cost {
    return { credits: Math.ceil(req.text.length * MCP_PRICES.voiceElevenV4.value), usdMicros: 0 };
  }
  async collect(ref: JobRef, outPath: string) {
    await this.download(ref, outPath);
    return { path: outPath, durationMs: 0 };
  }
  /** Not used by the runner (it drives submit/poll/collect so the creation id is stored first). */
  async synthesize(req: VoiceRequest): Promise<{ path: string; durationMs: number; cost: Cost }> {
    const job = await this.submit({ ...req, voiceNumber: Number(req.voiceId) || VOICES.narrator });
    const st = await this.poll(job);
    if (st.state !== 'done') throw new Error(st.state === 'failed' ? st.reason : 'still running');
    await this.collect(job, req.outPath);
    return { path: req.outPath, durationMs: 0, cost: { credits: Math.max(job.credits ?? 0, st.credits ?? 0), usdMicros: 0 } };
  }
  async listVoices() {
    const male = Object.entries(VOICES.male).map(([age, id]) => ({ id: String(id), label: `ro male ${age}`, gender: 'male' }));
    const female = VOICES.female.map((id) => ({ id: String(id), label: 'ro female', gender: 'female' }));
    return [...male, ...female];
  }
}

export class McpSfxProvider extends McpProvider<SfxRequest> implements SfxProvider {
  constructor(d: McpDeps) {
    super(d, 'sfx');
  }
  protected args(req: SfxRequest) {
    return sfxArgs(req.prompt, req.durationSec);
  }
  estimate(req: SfxRequest): Cost {
    return { credits: req.durationSec * MCP_PRICES.sfx.value, usdMicros: 0 };
  }
  async collect(ref: JobRef, outPath: string) {
    await this.download(ref, outPath);
    return { path: outPath, durationMs: 0 };
  }
}

export class McpLipSyncProvider extends McpProvider<LipSyncRequest> implements LipSyncProvider {
  readonly maxSourceSec = 30;
  constructor(d: McpDeps) {
    super(d, 'lipsync');
  }
  protected args(req: LipSyncRequest) {
    if (!req.videoRef || !req.audioRef) throw new PermanentStepError('Lip-sync needs the video and voice creation ids.');
    return lipsyncArgs(req.videoRef, req.audioRef);
  }
  estimate(req: LipSyncRequest): Cost {
    return { credits: req.durationSec * MCP_PRICES.lipsyncLatentsync.value, usdMicros: 0 };
  }
  async collect(ref: JobRef, outPath: string) {
    await this.download(ref, outPath);
    return { path: outPath, durationMs: 0 };
  }
}
