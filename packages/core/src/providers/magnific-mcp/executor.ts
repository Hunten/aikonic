import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { stepEstimate } from '../../cost/estimate';
import { NotFoundError } from '../../db/repos/episodes';
import type { Env } from '../../env';
import { FfmpegAbortedError, probeDurationMs, type MediaKit } from '../../media/ffmpeg';
import { mixShot } from '../../media/mix';
import { profileFor, type MediaProfile } from '../../media/profile';
import { clipSecondsFor, LEAD_IN_MS } from '../../media/timing';
import type { Character } from '../../screenplay/schema';
import { spokenText } from '../mock/media';
import { FALLBACK_SUBJECT, type StepContext, type StepExecutor, type StepResult } from '../registry';
import { NeedsHumanError, PermanentStepError, StepInterruptedError, type JobRef, type RemoteHooks, type SubmittedJob } from '../types';
import { SubmitBatcher, WaitPool, wasToolCalled } from './batch';
import { launchState, McpCli, McpUnknownOutcomeError } from './cli';
import { realFetcher, type Fetcher } from './fetcher';
import {
  McpImageProvider,
  McpLipSyncProvider,
  McpNoUrlError,
  McpSfxProvider,
  McpVideoProvider,
  McpVoiceProvider,
  PROVIDER_ID,
  type McpDeps,
} from './providers';
import { imageRefsFor, motionPrompt, refImagePrompt, startFramePrompt, VOICES, voiceFor } from './tools';

/**
 * Live step executor (DECISIONS 2026-12-12 late evening + "paralelism maxim"): SCREENPLAY through `claude -p`
 * (one trailer call), every media step through the Magnific MCP providers, QA a pass-through, MIX with ffmpeg.
 *
 * Remote steps follow CLAUDE.md "remote jobs store remote_ref before waiting; never re-submit":
 * 1. a step with a `remote_ref` only waits on it (restart, retry after a download error);
 * 2. otherwise a "submit pending" marker (with the manual-retry cycle) is written BEFORE the submit launch; the
 *    creation id is stored as `remote_ref` as soon as the launch answers, then the step waits;
 * 3. a submit launch with an unknown outcome (timeout, crash, no answer, a tool error of any kind) leaves the marker: the next run refuses to
 *    submit again (`mcp_submit_unknown`, shot FAILED) until a person presses Retry (new cycle);
 * 4. a creation Magnific reports as failed clears `remote_ref`, so the automatic retry submits a new one;
 * 5. every launch is counted (llm_calls); a submit runs once per cycle; waiting on one creation is capped by time
 *    (MCP_MAX_WAIT_SEC per creation and cycle); a finished creation without a reported price is charged its estimate.
 */

export const FILES = {
  voiceSrc: 'voice.src',
  voice: 'voice.wav',
  start: 'start.img',
  video: 'video.mp4',
  sfx: 'sfx.src',
  lipsync: 'lipsync.mp4',
  final: 'final.ts',
} as const;

export type McpExecutorOptions = {
  env: Env;
  kit: MediaKit;
  cli: McpCli;
  fetcher?: Fetcher;
  screenplay: (ctx: StepContext) => Promise<StepResult>;
  profile?: MediaProfile;
  /** Submit batching window in ms (tests use a small one). */
  batchWindowMs?: number;
  /** Pause before asking again for a creation that came back without a URL / was left out of an answer (tests: small). */
  backoffMs?: number;
};

/** A submit the tool refused before running it (clear validation error, no id) is retried at most this often per cycle. */
export const MAX_REFUSAL_RETRIES = 1;
/** A creation Magnific reports as failed is bought again at most this often per cycle (then the shot degrades). */
export const MAX_REBUYS = 1;
/** Answers "finished, but no URL" for one creation before the step gives up (it is never bought again). */
export const MAX_NO_URL = 3;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

const ZERO = { credits: 0, usdMicros: 0 };


export function createMagnificMcpExecutor(o: McpExecutorOptions): StepExecutor & { deps: McpDeps } {
  const backoffMs = o.backoffMs ?? 2000;
  const deps: McpDeps = {
    batcher: new SubmitBatcher(o.cli, o.batchWindowMs ?? 250),
    waiter: new WaitPool(o.cli, 4, o.backoffMs ?? 3000),
    fetcher: o.fetcher ?? realFetcher,
  };
  const image = new McpImageProvider(deps);
  const video = new McpVideoProvider(deps);
  const voice = new McpVoiceProvider(deps);
  const sfx = new McpSfxProvider(deps);
  const lipsync = new McpLipSyncProvider(deps);

  type Remote = {
    submit: (key: string, hooks: RemoteHooks) => Promise<SubmittedJob>;
    poll: typeof image.poll;
    download: (ref: JobRef, out: string, signal?: AbortSignal) => Promise<string>;
  };

  /** Submit-or-resume, wait, download. Returns the creation id. */
  async function remote(ctx: StepContext, p: Remote, outPath: string): Promise<string> {
    const { signal } = ctx;
    if (!ctx.checkpoint) throw new PermanentStepError('remote steps need the runner checkpoint');
    let meta: Record<string, unknown> = { ...(ctx.step.outputMeta ?? {}) };
    const save = (patch: { remoteRef?: string | null; meta?: Record<string, unknown> }) => {
      meta = { ...(ctx.checkpoint!(patch).outputMeta ?? {}) };
    };
    /**
     * Ledger (REVIEW-PIPELINE items 4 + 6): the credits booked for the current creation are brought to `target`, read
     * from the DB first (a cancel may have booked this step meanwhile), so nothing is booked twice. Down only for a
     * price read from the tool's own answer.
     */
    const bookTo = (target: number, allowDown: boolean) => {
      save({});
      const booked = Number(meta.mcpRefCharged ?? 0);
      const delta = Math.round(target) - booked;
      if (delta === 0 || (delta < 0 && !allowDown)) return;
      ctx.onCharge?.(delta);
      save({ meta: { mcpRefCharged: booked + delta } });
    };
    /**
     * Books the creation of this submit at `credits` unless something is booked for it already. Works when the step row
     * is gone (SPLIT): `bookCredits` still reaches the ledger and the film; the booked amount is then kept locally.
     */
    const bookOnce = (credits: number) => {
      try {
        bookTo(credits, false);
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
        if (Math.round(credits) > 0) ctx.onCharge?.(Math.round(credits));
      }
    };
    const est = ctx.step.estCredits;
    const cycle = Number(meta.cycle ?? 0);
    const logDir = join(ctx.episodeDir, 'llm');
    const hooks = { signal, logDir, onCall: ctx.onLlmCall, onCharge: ctx.onCharge, onViolation: ctx.onViolation };
    let ref = ctx.step.remoteRef;
    if (!ref) {
      if (meta.mcpSubmitPending === cycle) {
        // The creation may exist (unless the stream showed that the tool was never called): book it once, buy nothing.
        if (meta.mcpToolCalled !== false) bookTo(Math.max(est, Number(meta.mcpRefCharged ?? 0)), false);
        throw new PermanentStepError(
          'A Magnific submit call ended without a verifiable answer, so the creation may exist and may have been charged. Nothing is submitted again automatically: check the Magnific library; the admin can press Retry to submit once more.',
          'mcp_submit_unknown',
        );
      }
      let job: SubmittedJob;
      try {
        job = await p.submit(ctx.step.id, { ...hooks, beforeLaunch: () => save({ meta: { mcpSubmitPending: cycle, mcpToolCalled: null, mcpRefCharged: 0 } }) });
      } catch (e) {
        if (wasToolCalled(e)) {
          // Re-check 2 finding B: the tool was called for this step and no verified id came back (no answer, a tool
          // error of any kind, an unknown shape): the creation may exist. It is booked at its estimate, the marker stays,
          // and it is never submitted again automatically (only the admin's Retry starts a new cycle).
          // Booked first: if the step row is gone (a SPLIT replaced its shot), the money still reaches the ledger.
          // A pause (Magnific login/credits, violation) or a cancel is rethrown as is: on resume the marker makes the
          // step `mcp_submit_unknown` below.
          bookOnce(est);
          save({ meta: { mcpToolCalled: true } });
        } else if ((e as { preChargeRefusal?: boolean }).preChargeRefusal) {
          // The tool's own text is a clear validation refusal with no creation id: nothing was made. One automatic
          // retry per cycle at most (the runner's own retry budget is not that bound), then the step gives up.
          const refusals = meta.mcpRefusalCycle === cycle ? Number(meta.mcpRefusals ?? 0) : 0;
          // The one retry goes without references (the first real film: Flux 1.1 refused 2-3 references), so a
          // refused reference can never turn a shot into a still frame; nothing is booked for a refused call.
          save({ meta: { mcpSubmitPending: null, mcpRefusalCycle: cycle, mcpRefusals: refusals + 1, mcpNoRefsCycle: cycle } });
          if (refusals >= MAX_REFUSAL_RETRIES) throw e;
          throw new Error(`${(e as Error).message} (one automatic retry${ctx.step.step === 'START_FRAME' || ctx.step.step === 'REF_IMAGE' ? ' without references' : ''})`);
        } else if (
          // The tool was never called and the launch ended with its result line, the process never started, or the
          // Claude login failed before any tool call was seen: nothing was created, so the marker is cleared.
          // (A usage limit with the result line also lands here through `notCalled`.)
          (e as { notCalled?: boolean }).notCalled ||
          (e instanceof NeedsHumanError && /could not be started/.test(e.message)) ||
          (e instanceof NeedsHumanError && e.reason === 'login' && (launchState(e)?.calls.length ?? 0) === 0)
        ) {
          save({ meta: { mcpSubmitPending: null } });
        } else {
          save({ meta: { mcpToolCalled: false } });
        }
        if (e instanceof McpUnknownOutcomeError) {
          throw new PermanentStepError(`${e.message} Nothing is submitted again automatically.`, 'mcp_submit_unknown');
        }
        throw e;
      }
      ref = job.remoteRef;
      const reported = job.creditsVerified ? Math.max(0, job.credits ?? 0) : 0;
      // Booked first (item 6: a cancel after this point still counts it; a SPLIT may delete the row meanwhile), then the
      // id is stored. Re-check 2 finding C: a number in the submit answer may be anything (a balance, another item's
      // price), so at submit the booking is never below the estimate; a higher number is booked (over-booking pauses on
      // the budget, the safe side). Only a wait/get result that names this creation id may lower it (below).
      bookOnce(Math.max(est, reported));
      save({ remoteRef: ref, meta: { mcpSubmitPending: null, mcpToolCalled: true, mcpCreditsAssumed: reported < est, mcpNoUrlKey: null, mcpNoUrlN: 0 } });
    }
    const waitKey = `${ref}:${cycle}`;
    const pollHooks = {
      ...hooks,
      beforeLaunch: () => {
        const same = meta.mcpWaitKey === waitKey;
        const since = same ? Number(meta.mcpWaitSince ?? Date.now()) : Date.now();
        const n = same ? Number(meta.mcpWaits ?? 0) : 0;
        if (Date.now() - since > o.env.MCP_MAX_WAIT_SEC * 1000) {
          throw new PermanentStepError(
            `The creation ${ref} was still not finished after ${Math.round((Date.now() - since) / 60_000)} min (${n} wait calls). The admin can press Retry to keep waiting (it is not submitted again).`,
            'mcp_wait_limit',
          );
        }
        save({ meta: { mcpWaitKey: waitKey, mcpWaitSince: since, mcpWaits: n + 1 } });
      },
    };
    let st: Awaited<ReturnType<Remote['poll']>>;
    for (;;) {
      try {
        st = await p.poll({ provider: PROVIDER_ID, remoteRef: ref }, pollHooks);
        break;
      } catch (e) {
        if (!(e instanceof McpNoUrlError)) throw e;
        // Item 3: finished without a usable URL -> ask again by id (bounded), never buy it again.
        const n = (meta.mcpNoUrlKey === waitKey ? Number(meta.mcpNoUrlN ?? 0) : 0) + 1;
        save({ meta: { mcpNoUrlKey: waitKey, mcpNoUrlN: n } });
        if (n >= MAX_NO_URL) {
          throw new PermanentStepError(`${e.message} Gave up after ${n} answers without a URL; the creation is not bought again.`, 'mcp_no_url');
        }
        await sleep(backoffMs, signal);
        if (signal?.aborted) throw new StepInterruptedError();
      }
    }
    if (st.state !== 'running' && st.creditsVerified && (st.credits ?? 0) > 0) {
      bookTo(st.credits!, true); // the price Magnific itself reported for this creation
      save({ meta: { mcpCreditsAssumed: false } });
    }
    if (st.state === 'failed') {
      // A creation Magnific itself reports as failed (e.g. moderation): bought again at most MAX_REBUYS times per
      // cycle, then the shot is given up (the film still ends: the runner substitutes or drops the shot).
      const rebuys = meta.mcpRebuyCycle === cycle ? Number(meta.mcpRebuys ?? 0) : 0;
      save({ remoteRef: null, meta: { mcpRefCharged: 0, mcpRebuyCycle: cycle, mcpRebuys: rebuys + 1 } });
      if (rebuys >= MAX_REBUYS) {
        throw new PermanentStepError(`Magnific could not make this ${ctx.step.step.toLowerCase()} (${st.reason}); not bought again.`, 'mcp_creation_failed');
      }
      throw new Error(`Magnific could not make this ${ctx.step.step.toLowerCase()}: ${st.reason}`);
    }
    if (st.state !== 'done') throw new Error('The creation is not finished.');
    // A failed download keeps remote_ref: the retry waits on the same id (a fresh signed URL), never resubmits.
    await p.download({ provider: PROVIDER_ID, remoteRef: ref }, outPath, signal);
    return ref;
  }

  const via = <R>(prov: { submitKeyed: (k: string, r: R, h: object) => Promise<SubmittedJob>; poll: typeof image.poll; download: (ref: JobRef, out: string, s?: AbortSignal) => Promise<string> }, req: R): Remote => ({
    submit: (key, hooks) => prov.submitKeyed(key, req, hooks),
    poll: (ref, hooks) => prov.poll(ref, hooks),
    download: (ref, out, s) => prov.download(ref, out, s),
  });

  async function convert(args: string[], out: string, signal?: AbortSignal): Promise<void> {
    const tmp = `${out}.tmp`;
    try {
      await o.kit.runFfmpeg([...args, tmp], { signal });
      renameSync(tmp, out);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  function characterIndex(chars: Character[], id: string | undefined): { c: Character | undefined; i: number } {
    const i = chars.findIndex((c) => c.id === id);
    return { c: i >= 0 ? chars[i] : undefined, i: Math.max(0, i) };
  }

  async function media(ctx: StepContext): Promise<StepResult> {
    const ep = ctx.episode;
    const chars = ep.characters ?? [];
    const aspect = ep.aspect;
    const { signal } = ctx;
    if (ctx.step.step === 'REF_IMAGE') {
      const c = chars.find((x) => x.id === ctx.step.subject);
      if (!c) throw new PermanentStepError(`Unknown character ${ctx.step.subject}.`);
      const dir = join(ctx.episodeDir, 'refs');
      mkdirSync(dir, { recursive: true });
      const out = join(dir, `${c.id}.img`);
      const req = { prompt: refImagePrompt(c, ep.styleBible), aspect: '2:3' as const, resolution: '1k', referencePaths: [], outPath: out };
      const id = await remote(ctx, via(image, req), out);
      return { ...ZERO, outputPath: out, outputMeta: { creationId: id } };
    }
    const shot = ctx.shot;
    if (!shot || !ctx.shotDir) throw new PermanentStepError(`${ctx.step.step} needs a shot folder`);
    const dir = ctx.shotDir;
    mkdirSync(dir, { recursive: true });
    const spec = shot.spec;
    const f = (name: keyof typeof FILES) => join(dir, FILES[name]);
    const clip = clipSecondsFor(shot.finalSec ?? shot.plannedSec);
    switch (ctx.step.step) {
      case 'VOICE': {
        const text = spokenText(spec);
        if (!text) throw new PermanentStepError('This shot has no line to voice.');
        const speaker = spec.kind === 'dialogue' ? characterIndex(chars, spec.dialogue[0]?.characterId) : null;
        const voiceNumber = speaker ? voiceFor(speaker.c, speaker.i) : VOICES.narrator;
        const req = { text, language: ep.language, voiceId: String(voiceNumber), voiceNumber, outPath: f('voiceSrc') };
        const id = await remote(ctx, via(voice, req), f('voiceSrc'));
        // The original voice as 48 kHz mono WAV (MIX uses it, never the 16 kHz track inside the lip-sync file).
        await convert(['-i', f('voiceSrc'), '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 'wav'], f('voice'), signal);
        const durationMs = probeDurationMs(await o.kit.ffprobeJson(f('voice'), [], { signal }));
        return { ...ZERO, outputPath: f('voice'), outputMeta: { durationMs, creationId: id, voiceId: voiceNumber } };
      }
      case 'START_FRAME': {
        // One `image` reference per character in frame that has an image (primary first, at most MAX_IMAGE_REFS); the
        // prompt names them in the same order and still describes every character word for word. After a refusal the
        // retry of this cycle sends none (and the prompt mentions no reference number).
        const meta = ctx.step.outputMeta ?? {};
        const noRefs = meta.mcpNoRefsCycle !== undefined && meta.mcpNoRefsCycle === Number(meta.cycle ?? 0);
        const refs = noRefs ? [] : imageRefsFor(spec, ctx.charRefs, chars);
        const req = {
          prompt: startFramePrompt(spec, chars, ep.styleBible, refs),
          aspect,
          resolution: '1k',
          referencePaths: [],
          outPath: f('start'),
          imageRefs: refs.map((r) => r.identifier),
        };
        const id = await remote(ctx, via(image, req), f('start'));
        // `styleRefs` (the count) keeps the key older rows use.
        return { ...ZERO, outputPath: f('start'), outputMeta: { creationId: id, styleRefs: refs.length } };
      }
      case 'END_FRAME':
        return { ...ZERO, outputMeta: { skipped: 'no end frame on Veo 3.1 Lite' } };
      case 'VIDEO': {
        const start = ctx.refs?.START_FRAME;
        if (!start) throw new PermanentStepError('The start frame creation id is missing.');
        const req = { startFramePath: f('start'), startFrameRef: start, motionPrompt: motionPrompt(spec), durationSec: clip, resolution: '720p' as const, aspect };
        const id = await remote(ctx, via(video, req), f('video'));
        const durationMs = probeDurationMs(await o.kit.ffprobeJson(f('video'), [], { signal }));
        return { ...ZERO, outputPath: f('video'), outputMeta: { durationMs, creationId: id, clipSec: clip } };
      }
      case 'SFX': {
        // Starts with the shot (before TIMING): voiced shots ask for the longest clip, MIX trims it to the shot.
        const sec = spec.kind === 'silent' ? clipSecondsFor(spec.durationSec) : 8;
        const prompt = spec.sfxCue?.trim() || `ambience of ${spec.sceneLocation}`;
        const id = await remote(ctx, via(sfx, { prompt, durationSec: sec }), f('sfx'));
        return { ...ZERO, outputPath: f('sfx'), outputMeta: { creationId: id, sec } };
      }
      case 'LIPSYNC': {
        const v = ctx.refs?.VIDEO;
        const a = ctx.refs?.VOICE;
        if (!v || !a) throw new PermanentStepError('Lip-sync needs the video and voice creation ids.');
        const id = await remote(ctx, via(lipsync, { videoPath: f('video'), audioPath: f('voice'), durationSec: clip, videoRef: v, audioRef: a }), f('lipsync'));
        return { ...ZERO, outputPath: f('lipsync'), outputMeta: { creationId: id } };
      }
      case 'QA':
        return { ...ZERO, outputMeta: { pass: true, score: 1, passThrough: true } };
      case 'MIX': {
        const profile = o.profile ?? profileFor(aspect);
        if (ctx.step.subject === FALLBACK_SUBJECT) {
          // REVIEW-PIPELINE item 1: the shot failed for good. Free substitute from what is already paid for: its own start
          // frame (else the runner's pick: the previous good frame or a character image) held still, with its voice as
          // narration and its SFX if they exist. Nothing is bought here.
          const still = existsSync(f('start')) ? f('start') : ctx.fallbackImage && existsSync(ctx.fallbackImage) ? ctx.fallbackImage : null;
          if (!still) throw new PermanentStepError('No image to hold for this shot; it is left out.', 'fallback_no_image');
          const voice = spec.kind !== 'silent' && existsSync(f('voice')) ? f('voice') : undefined;
          // Long enough for the whole line (a line_too_long shot keeps its voice as narration over the still).
          const voiceMs = voice ? probeDurationMs(await o.kit.ffprobeJson(voice, [], { signal })) : 0;
          const finalSec = Math.max(shot.finalSec ?? clipSecondsFor(shot.plannedSec), Math.ceil((voiceMs + LEAD_IN_MS + 400) / 1000));
          const { durationMs } = await mixShot(
            o.kit,
            {
              video: still,
              voice,
              voiceDelayMs: LEAD_IN_MS,
              sfx: existsSync(f('sfx')) ? f('sfx') : undefined,
              finalSec,
              profile,
              out: f('final'),
            },
            { signal },
          );
          return { ...ZERO, outputPath: f('final'), outputMeta: { durationMs, fallback: still === f('start') ? 'own_frame' : 'borrowed_frame' } };
        }
        const finalSec = shot.finalSec ?? clip;
        const dialogue = spec.kind === 'dialogue';
        const { durationMs } = await mixShot(
          o.kit,
          {
            video: dialogue ? f('lipsync') : f('video'),
            voice: spec.kind === 'silent' ? undefined : f('voice'),
            // Lip-sync follows the voice from t=0 (measured on docs/assets/mcp-test): no lead-in for dialogue.
            voiceDelayMs: dialogue ? 0 : LEAD_IN_MS,
            sfx: existsSync(f('sfx')) ? f('sfx') : undefined,
            finalSec,
            profile,
            out: f('final'),
          },
          { signal },
        );
        return { ...ZERO, outputPath: f('final'), outputMeta: { durationMs } };
      }
      default:
        return { ...ZERO, outputMeta: { skipped: true } };
    }
  }

  return {
    deps,
    provider: `claude-cli+${PROVIDER_ID}`,
    rendersMedia: true,
    parallel: true,
    estimate: ({ episode, shot, step }) => stepEstimate(step.step, shot?.spec ?? null, episode.qualityProfile, shot?.finalSec),
    run: async (ctx) => {
      if (ctx.step.step === 'SCREENPLAY') return o.screenplay(ctx);
      if (ctx.episode.qualityProfile.pipeline !== 'magnific-mcp') {
        // Created before live mode: its estimate was mock/free, so nothing paid may run for it.
        throw new PermanentStepError(
          'This film was created before real generation was switched on (its cost estimate is not for Magnific). Create it again.',
          'profile_not_live',
        );
      }
      try {
        return await media(ctx);
      } catch (e) {
        if (e instanceof FfmpegAbortedError || (ctx.signal?.aborted && !(e instanceof PermanentStepError))) throw new StepInterruptedError();
        throw e;
      }
    },
  };
}
