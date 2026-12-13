import { renameSync, rmSync } from 'node:fs';
import { LEAD_IN_MS } from './timing';
import type { MediaKit, ProbeResult, RunOpts } from './ffmpeg';
import type { MediaProfile } from './profile';

/**
 * MIX (PLAN section 8 step 7, PLAN-PHASE3 A5): normalise the video to the HLS profile, voice at full level starting
 * at 0.3 s and padded to `finalSec` (never cut, never stretched), an optional music bed ducked under the voice
 * (amendment 2: a mock 110 Hz bed synthesised here when the shot has a `musicCue`), one MPEG-TS file per shot.
 */
export type MixInput = {
  video: string;
  /** Voice WAV; absent for silent shots (silence is generated). */
  voice?: string;
  /** Mock music bed parameters; absent = no bed. */
  music?: { intensity: number };
  /** Voice start in ms (default the 300 ms lead-in; 0 for lip-synced dialogue, whose lips follow the voice from t=0). */
  voiceDelayMs?: number;
  /** SFX / ambience file (any format ffmpeg reads): trimmed or padded to the shot, ducked under the voice. */
  sfx?: string;
  finalSec: number;
  profile: MediaProfile;
  /** Final path (`final.ts`); ffmpeg writes `<out>.tmp` first. */
  out: string;
};

export const MOCK_BED_HZ = 110;

/** Bed level: 0.5 at intensity 1, never below 0.15 so the ducking stays measurable. */
export function bedVolume(intensity: number): number {
  return Math.round(Math.max(0.15, Math.min(1, intensity) * 0.5) * 100) / 100;
}

/** SFX level under a voice (ducked further by the sidechain) and alone (silent shots). */
export const SFX_UNDER_VOICE = 0.45;
export const SFX_ALONE = 0.9;

export function buildMixArgs(m: MixInput): string[] {
  if (m.sfx) return buildSfxMixArgs(m);
  const { width: W, height: H, fps, gop } = m.profile;
  const D = m.finalSec;
  const frames = Math.round(D * fps);
  const args: string[] = ['-i', m.video];
  if (m.voice) args.push('-i', m.voice);
  else args.push('-f', 'lavfi', '-t', String(D), '-i', 'anullsrc=r=48000:cl=mono');
  if (m.music) args.push('-f', 'lavfi', '-t', String(D), '-i', `sine=f=${MOCK_BED_HZ}:r=48000`);
  const v =
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,` +
    `fps=${fps},tpad=stop_mode=clone:stop_duration=${D},format=yuv420p[v]`;
  const out = 'aformat=sample_rates=48000:channel_layouts=stereo[a]';
  const a = m.music
    ? `[1:a]adelay=${m.voiceDelayMs ?? LEAD_IN_MS}:all=1,apad=whole_dur=${D},asplit=2[vo][sc];[2:a]volume=${bedVolume(m.music.intensity)}[m];` +
      `[m][sc]sidechaincompress=threshold=0.03:ratio=10:attack=20:release=400[duck];` +
      `[duck][vo]amix=inputs=2:normalize=0:duration=longest,${out}`
    : `[1:a]adelay=${m.voiceDelayMs ?? LEAD_IN_MS}:all=1,apad=whole_dur=${D},${out}`;
  args.push(
    '-filter_complex', `${v};${a}`,
    '-map', '[v]', '-map', '[a]',
    '-frames:v', String(frames), '-t', String(D),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'high', '-level', '4.0',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-force_key_frames', 'expr:eq(n,0)',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', `${m.out}.tmp`,
  );
  return args;
}

/**
 * MIX with an SFX bed (Magnific pipeline; same video chain and output as the mock mix): original voice (48 kHz WAV)
 * at full level from `voiceDelayMs`, SFX resampled to 48 kHz, ducked under the voice by a sidechain compressor.
 */
function buildSfxMixArgs(m: MixInput): string[] {
  const { width: W, height: H, fps, gop } = m.profile;
  const D = m.finalSec;
  const frames = Math.round(D * fps);
  const delay = m.voiceDelayMs ?? LEAD_IN_MS;
  const args: string[] = ['-i', m.video];
  if (m.voice) args.push('-i', m.voice);
  else args.push('-f', 'lavfi', '-t', String(D), '-i', 'anullsrc=r=48000:cl=mono');
  args.push('-i', m.sfx!);
  const v =
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,` +
    `fps=${fps},tpad=stop_mode=clone:stop_duration=${D},format=yuv420p[v]`;
  const fmt = 'aresample=48000,aformat=sample_rates=48000:channel_layouts=mono';
  const out = 'aformat=sample_rates=48000:channel_layouts=stereo[a]';
  const sfxLevel = m.voice ? SFX_UNDER_VOICE : SFX_ALONE;
  const a =
    `[1:a]${fmt},adelay=${delay}:all=1,apad=whole_dur=${D},atrim=0:${D},asplit=2[vo][sc];` +
    `[2:a]${fmt},volume=${sfxLevel},apad=whole_dur=${D},atrim=0:${D}[fx];` +
    `[fx][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck];` +
    `[duck][vo]amix=inputs=2:normalize=0:duration=longest,atrim=0:${D},${out}`;
  args.push(
    '-filter_complex', `${v};${a}`,
    '-map', '[v]', '-map', '[a]',
    '-frames:v', String(frames), '-t', String(D),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'high', '-level', '4.0',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-force_key_frames', 'expr:eq(n,0)',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', `${m.out}.tmp`,
  );
  return args;
}

/** Checks a written segment against the profile; returns the problems (empty = good). */
export function checkSegment(p: ProbeResult, profile: MediaProfile, finalSec: number): string[] {
  const errs: string[] = [];
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  if (!v) return ['no video stream'];
  if (v.codec_name !== 'h264') errs.push(`video codec ${v.codec_name}`);
  if (v.width !== profile.width || v.height !== profile.height) errs.push(`size ${v.width}x${v.height}`);
  if (v.pix_fmt !== 'yuv420p') errs.push(`pix_fmt ${v.pix_fmt}`);
  if (v.r_frame_rate !== `${profile.fps}/1`) errs.push(`fps ${v.r_frame_rate}`);
  const frames = Number(v.nb_read_packets ?? NaN);
  if (frames !== Math.round(finalSec * profile.fps)) errs.push(`frames ${v.nb_read_packets}`);
  const first = p.packets?.find((k) => k.stream_index === v.index);
  if (!first || !first.flags?.startsWith('K')) errs.push('first video packet is not a keyframe');
  if (!a) errs.push('no audio stream');
  else {
    if (a.codec_name !== 'aac') errs.push(`audio codec ${a.codec_name}`);
    if (a.sample_rate !== '48000' || a.channels !== 2) errs.push(`audio ${a.sample_rate} Hz ${a.channels} ch`);
  }
  return errs;
}

/** Probe arguments used by `mixShot`: packet counts of all streams, then the first video packet only. */
export const COUNT_PROBE_ARGS = ['-count_packets'];
export const FIRST_PACKET_PROBE_ARGS = ['-show_packets', '-select_streams', 'v', '-read_intervals', '%+#1'];

export async function mixShot(kit: MediaKit, m: MixInput, opts: RunOpts = {}): Promise<{ durationMs: number }> {
  const tmp = `${m.out}.tmp`;
  try {
    await kit.runFfmpeg(buildMixArgs(m), opts);
    // -read_intervals also limits the packet count, so the two facts come from two probes.
    const counted = await kit.ffprobeJson(tmp, COUNT_PROBE_ARGS, opts);
    const first = await kit.ffprobeJson(tmp, FIRST_PACKET_PROBE_ARGS, opts);
    const probe: ProbeResult = { ...counted, packets: first.packets ?? [] };
    const errs = checkSegment(probe, m.profile, m.finalSec);
    if (errs.length > 0) throw new Error(`MIX output does not match the profile: ${errs.join('; ')}`);
    renameSync(tmp, m.out);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { durationMs: Math.round(m.finalSec * 1000) };
}
