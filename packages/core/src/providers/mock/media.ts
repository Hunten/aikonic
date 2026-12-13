import { copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { stepEstimate } from '../../cost/estimate';
import type { Env } from '../../env';
import { FfmpegAbortedError, probeDurationMs, type MediaKit } from '../../media/ffmpeg';
import { mixShot } from '../../media/mix';
import { profileFor, type MediaProfile } from '../../media/profile';
import type { ShotSpec } from '../../screenplay/schema';
import type { StepContext, StepExecutor, StepResult } from '../registry';
import { PermanentStepError, StepInterruptedError } from '../types';
import { createMockExecutor } from './executor';

/**
 * Mock providers that render real files with ffmpeg (PLAN-PHASE3 B). Zero credits, price-table estimates as the
 * file-less mock, `mockFail` kept, `MOCK_STEP_MS` still delays each step. Files go to `chunk_<n>/shot_<id>/`
 * (`ctx.shotDir`). Never starts `claude`: SCREENPLAY is delegated (fixture LLM in mock mode, the caller's engine in
 * hybrid).
 */

export const MOCK_VOICE_FILE = 'voice.wav';
export const MOCK_START_FILE = 'start.png';
export const MOCK_END_FILE = 'end.png';
export const MOCK_VIDEO_FILE = 'video.mp4';
export const MOCK_LIPSYNC_FILE = 'lipsync.mp4';
export const MIX_FILE = 'final.ts';

/** Off-profile on purpose (960x540, 30 fps, no audio) so MIX normalisation is exercised. */
const MOCK_VIDEO = { width: 960, height: 540, fps: 30 };

export function spokenText(spec: ShotSpec): string | null {
  if (spec.kind === 'dialogue') return spec.dialogue[0]?.line ?? null;
  if (spec.kind === 'narration') return spec.narration ?? null;
  return null;
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Mock TTS length: words / MOCK_TTS_WPS seconds, at least 0.6 s. */
export function mockVoiceSec(text: string, wps: number): number {
  return Math.max(0.6, wordCount(text) / wps);
}

/** Shot colour: hue from the shot order (no drawtext in this ffmpeg: shots are told apart by colour + squares). */
export function shotColour(seq: number, lightness = 0.42): string {
  const h = ((seq * 47) % 360) / 360;
  const s = 0.55;
  const l = lightness;
  const f = (n: number) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `0x${[f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StepInterruptedError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new StepInterruptedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Runs ffmpeg into `<out>.tmp` and renames; the `.tmp` never survives a failure. */
async function render(kit: MediaKit, args: string[], out: string, signal?: AbortSignal): Promise<void> {
  const tmp = `${out}.tmp`;
  try {
    await kit.runFfmpeg([...args, tmp], { signal });
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export type FfmpegMockOptions = { profile?: MediaProfile };

export function createFfmpegMockExecutor(
  kit: MediaKit,
  env: Env,
  opts: FfmpegMockOptions & { screenplay?: (ctx: StepContext) => Promise<StepResult> } = {},
): StepExecutor {
  const fileless = createMockExecutor(env.MOCK_STEP_MS);
  const screenplay = opts.screenplay ?? fileless.run;

  async function media(ctx: StepContext): Promise<StepResult> {
    const { shot, signal } = ctx;
    if (!shot || !ctx.shotDir) throw new PermanentStepError(`${ctx.step.step} needs a shot folder`);
    const dir = ctx.shotDir;
    mkdirSync(dir, { recursive: true });
    const spec = shot.spec;
    const seq = ctx.seq ?? 1;
    const finalSec = shot.finalSec ?? shot.plannedSec;
    const profile = opts.profile ?? profileFor(ctx.episode.aspect);
    const zero = { credits: 0, usdMicros: 0 };
    switch (ctx.step.step) {
      case 'VOICE': {
        const text = spokenText(spec);
        if (!text) throw new PermanentStepError('This shot has no line to voice.');
        const sec = mockVoiceSec(text, env.MOCK_TTS_WPS).toFixed(3);
        const out = join(dir, MOCK_VOICE_FILE);
        // A tone with a 3 Hz syllable-like envelope, 48 kHz mono.
        const src = `aevalsrc='0.35*sin(2*PI*220*t)*(0.55+0.45*sin(2*PI*3*t))':s=48000:d=${sec}`;
        await render(kit, ['-f', 'lavfi', '-i', src, '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav'], out, signal);
        const durationMs = probeDurationMs(await kit.ffprobeJson(out, [], { signal }));
        return { ...zero, outputPath: out, outputMeta: { durationMs } };
      }
      case 'START_FRAME':
      case 'END_FRAME': {
        const out = join(dir, ctx.step.step === 'START_FRAME' ? MOCK_START_FILE : MOCK_END_FILE);
        const src = `gradients=s=${MOCK_VIDEO.width}x${MOCK_VIDEO.height}:c0=${shotColour(seq)}:c1=${shotColour(seq, 0.2)}:d=1`;
        await render(kit, ['-f', 'lavfi', '-i', src, '-frames:v', '1', '-c:v', 'png', '-f', 'image2'], out, signal);
        return { ...zero, outputPath: out };
      }
      case 'VIDEO': {
        const firstRun = ctx.priorFailures === 0 && Number(ctx.step.outputMeta?.cycle ?? 0) === 0;
        if (spec.mockFail && firstRun) throw new PermanentStepError('Simulated failure (mock): press Retry for this shot.');
        const out = join(dir, MOCK_VIDEO_FILE);
        const { width: w, height: h, fps } = MOCK_VIDEO;
        // A moving box (motion) and `seq` small squares in the top-left corner (the shot number).
        const boxes = [`drawbox=x='mod(t*180,${w - 80})':y=${Math.round(h * 0.55)}:w=80:h=80:color=white@0.85:t=fill`];
        for (let i = 0; i < Math.min(seq, 30); i++) {
          const col = i % 10;
          const row = Math.floor(i / 10);
          boxes.push(`drawbox=x=${24 + col * 30}:y=${24 + row * 30}:w=20:h=20:color=white:t=fill`);
        }
        await render(
          kit,
          [
            '-f', 'lavfi', '-i', `color=c=${shotColour(seq)}:s=${w}x${h}:r=${fps}:d=${finalSec}`,
            '-vf', boxes.join(','), '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-f', 'mp4',
          ],
          out,
          signal,
        );
        return { ...zero, outputPath: out, outputMeta: { durationMs: finalSec * 1000 } };
      }
      case 'LIPSYNC': {
        const out = join(dir, MOCK_LIPSYNC_FILE);
        copyFileSync(join(dir, MOCK_VIDEO_FILE), `${out}.tmp`);
        renameSync(`${out}.tmp`, out);
        return { ...zero, outputPath: out };
      }
      case 'QA':
        return { ...zero, outputMeta: { pass: true, score: 1 } };
      case 'MIX': {
        const out = join(dir, MIX_FILE);
        const video = join(dir, spec.kind === 'dialogue' ? MOCK_LIPSYNC_FILE : MOCK_VIDEO_FILE);
        const voice = spec.kind === 'silent' ? undefined : join(dir, MOCK_VOICE_FILE);
        const music = spec.musicCue ? { intensity: spec.musicCue.intensity } : undefined;
        const { durationMs } = await mixShot(kit, { video, voice, music, finalSec, profile, out }, { signal });
        return { ...zero, outputPath: out, outputMeta: { durationMs } };
      }
      default:
        return { ...zero, outputMeta: { mock: true } };
    }
  }

  return {
    provider: fileless.provider,
    rendersMedia: true,
    estimate: ({ episode, shot, step }) => stepEstimate(step.step, shot?.spec ?? null, episode.qualityProfile),
    run: async (ctx) => {
      if (ctx.step.step === 'SCREENPLAY') return screenplay(ctx);
      await sleep(env.MOCK_STEP_MS, ctx.signal);
      try {
        return await media(ctx);
      } catch (e) {
        if (e instanceof FfmpegAbortedError || ctx.signal?.aborted) throw new StepInterruptedError();
        throw e;
      }
    },
  };
}
