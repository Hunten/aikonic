/**
 * Pure player logic (PLAN-PHASE3 E1-E3), kept out of the components so it is unit-tested without a DOM:
 * engine choice, bar zones, seek clamp, overlay state.
 */

export type Engine = 'hls.js' | 'native' | 'none';

/** hls.js where MSE works (Chrome, Firefox, desktop Safari); native HLS on iPhone; `?player=native` forces native. */
export function chooseEngine(o: { mse: boolean; nativeHls: boolean; forceNative: boolean }): Engine {
  if (o.forceNative) return o.nativeHls ? 'native' : 'none';
  if (o.mse) return 'hls.js';
  return o.nativeHls ? 'native' : 'none';
}

export type Zones = { played: number; available: number; generating: number };

/** Bar zones as fractions of `expectedMs`: played, available (not yet played), still generating. They sum to 1. */
export function barZones(o: { expectedMs: number; availableMs: number; playedMs: number }): Zones {
  const total = Math.max(o.expectedMs, o.availableMs, 1);
  const avail = Math.min(Math.max(o.availableMs, 0), total);
  const played = Math.min(Math.max(o.playedMs, 0), avail);
  return { played: played / total, available: (avail - played) / total, generating: (total - avail) / total };
}

/** The available end: the larger of the server's `media.updated` value and the player's own seekable end. */
export function availableEnd(serverMs: number, playerMs: number): number {
  return Math.max(serverMs, playerMs);
}

/** Seeking never goes past what is available (a little before its end, so playback does not stall at once). */
export function clampSeek(targetMs: number, availableMs: number): number {
  return Math.round(Math.min(Math.max(targetMs, 0), Math.max(availableMs - 100, 0)));
}

export type OverlayState = 'none' | 'generating' | 'paused' | 'stopped' | 'blocked' | 'end';

/**
 * What covers the frame: playback waiting at the end of what is buffered in a film still being made -> "generating
 * the next sequence" (or "paused" / "stopped" when the episode is paused / failed, "blocked" when the next shot
 * failed and needs a Retry); after the real end of a finished film -> the end card.
 */
export function overlayState(o: { atAvailableEnd: boolean; videoEnded: boolean; ended: boolean; status: string; blocked?: boolean }): OverlayState {
  if (o.ended) return o.videoEnded ? 'end' : 'none';
  if (!o.atAvailableEnd && !o.videoEnded) return 'none';
  if (o.status.startsWith('PAUSED_')) return 'paused';
  if (o.status === 'FAILED' || o.status === 'CANCELLED') return 'stopped';
  if (o.blocked) return 'blocked';
  return 'generating';
}

/**
 * The media's own end in ms: the larger of the element's finite `duration` and the last buffered end. With one
 * discontinuity per shot the decoded timeline is longer than the playlist sum (REVIEW-PHASE3 item 1: 60.37 s for a
 * 60.000 s playlist), so the playlist sum must not be used as the end.
 */
export function mediaEndMs(durationSec: number, bufferedEndsSec: number[]): number {
  const d = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const b = bufferedEndsSec.length > 0 ? Math.max(...bufferedEndsSec) : 0;
  return Math.round(Math.max(d, b) * 1000);
}

/** About two frames at 24 fps: MSE with discontinuities can stop a few ms before `duration` without `ended`. */
export const END_TOLERANCE_MS = 80;

/**
 * The film is over when the element says so (`ended`), or when the playlist has ENDLIST, every segment has been
 * appended (end of stream) and playback is within END_TOLERANCE_MS of the media's own end. Never from the playlist sum.
 */
export function isFinished(o: {
  videoEnded: boolean;
  playlistEnded: boolean;
  endOfStream: boolean;
  currentMs: number;
  mediaEndMs: number;
  /** hls.js has the final playlist (not live) and has buffered its last fragment. */
  lastFragmentBuffered?: boolean;
  /** How long playback has not advanced although it should be playing (0 when it moves or the viewer paused). */
  stalledMs?: number;
}): boolean {
  if (o.videoEnded) return true;
  if (!o.playlistEnded || o.mediaEndMs <= 0) return false;
  if (o.endOfStream) return o.currentMs >= o.mediaEndMs - END_TOLERANCE_MS;
  // REVIEW-PAGES item 1: after a Retry the buffer can have a hole and hls.js never sends BUFFER_EOS; the element
  // then stops a few frames before its end (60.30 of 60.37 s) with `waiting` and never fires `ended`. Finish when the
  // last fragment is buffered and playback has really stalled within the tolerance of the media's end. A stall
  // anywhere else (a hole mid-film, a stale buffered end before the last fragment) never ends the film.
  return (
    o.lastFragmentBuffered === true &&
    (o.stalledMs ?? 0) >= END_STALL_MS &&
    o.currentMs >= o.mediaEndMs - END_STALL_TOLERANCE_MS
  );
}

/**
 * Wider than END_TOLERANCE_MS: seen live 65-70 ms short of the end; the other conditions (ENDLIST, last fragment
 * buffered, a 1 s stall) already rule out a mid-film stall, so a few frames more of margin cannot end the film early.
 */
export const END_STALL_TOLERANCE_MS = 300;

/** How long playback must be stuck near the end (without end of stream) before the film counts as over. */
export const END_STALL_MS = 1000;

export type ShotState = { id: string; seq: number; status: string };

/**
 * The shot that stops playback: the first shot (by `seq`) that is not READY, when it is FAILED. The playlist is
 * published only up to the first non-READY shot, so nothing after it can play until it is retried.
 */
export function blockingShot<S extends ShotState>(shots: S[]): S | null {
  const first = [...shots].sort((a, b) => a.seq - b.seq).find((s) => s.status !== 'READY');
  return first && first.status === 'FAILED' ? first : null;
}

/** True when playback is within half a second of the available end. */
export function isAtEnd(currentMs: number, availableMs: number): boolean {
  return availableMs > 0 && currentMs >= availableMs - 500;
}

/** m:ss */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ---------- File source (PLAN-WATCH W4): one progressive MP4 (the trailer), no hls.js ---------- */

/**
 * A finished file: everything is available, so expected = available = its duration (the element's own once known,
 * else the manifest's). Its zones never show "still generating".
 */
export function fileTimeline(manifestMs: number, elementDurationSec: number): { expectedMs: number; availableMs: number } {
  const el = Number.isFinite(elementDurationSec) && elementDurationSec > 0 ? Math.round(elementDurationSec * 1000) : 0;
  const ms = el > 0 ? el : Math.max(0, manifestMs);
  return { expectedMs: ms, availableMs: ms };
}

export type FileOverlay = 'none' | 'loading' | 'end';

/**
 * What covers a file's frame: only the element's own `ended` is the end (never a stall rule); a network stall while
 * playing shows a neutral "Loading…" note (never "Generating…"); nothing while the viewer paused.
 */
export function fileOverlay(o: { started: boolean; videoEnded: boolean; waiting: boolean; userPaused: boolean }): FileOverlay {
  if (o.videoEnded) return 'end';
  if (o.started && o.waiting && !o.userPaused) return 'loading';
  return 'none';
}

/** A file is finished only by the element's `ended` event. */
export function fileFinished(o: { videoEnded: boolean }): boolean {
  return o.videoEnded;
}

/** Time left on the bar's scale (never negative). */
export function remainingMs(currentMs: number, totalMs: number): number {
  return Math.max(0, Math.round(totalMs - currentMs));
}

/** -10 s / +10 s: through the same clamp as every other seek. */
export const SKIP_MS = 10_000;
export function skipTarget(currentMs: number, deltaMs: number, availableMs: number): number {
  return clampSeek(currentMs + deltaMs, availableMs);
}

/**
 * The AIKONIC intro (owner requirement 2026-12-12): before every film, after the viewer presses Play, in the same
 * player box. `idle` -> Play with an intro -> `intro` -> its end, error or stall -> `film`. The bar and the times
 * describe the film only; seek and skip wait for the film.
 */
export type IntroPhase = 'idle' | 'intro' | 'film';

/** What the Play button does now. */
export function introOnPlay(phase: IntroPhase, hasIntro: boolean): { phase: IntroPhase; playIntro: boolean } {
  if (phase === 'idle') return hasIntro ? { phase: 'intro', playIntro: true } : { phase: 'film', playIntro: false };
  return { phase, playIntro: phase === 'intro' };
}

/** The intro is over (ended, failed, missing or stalled): the film takes over. Only from `intro`. */
export function introDone(phase: IntroPhase): IntroPhase {
  return phase === 'intro' ? 'film' : phase;
}

/** An intro that has not moved for this long while it should play is given up (the film starts). */
export const INTRO_STALL_MS = 8000;

/**
 * The intro as waiting filler (owner requirement 2026-12-12, after the first real film): when the viewer lands on a
 * generated film that is still being made and cannot play yet, the intro starts at once, loops while nothing is ready
 * and gives way to the film as soon as its first segment is ready (the intro is not played again before the film).
 * Library trailers and films that are already playable keep "Play -> intro -> film".
 */
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
export function fillerFor(o: { canPlay: boolean; status: string; hasIntro: boolean }): boolean {
  return o.hasIntro && !o.canPlay && !TERMINAL.has(o.status);
}

export type FillerAction = 'none' | 'start' | 'loop' | 'switch' | 'stop';
/**
 * What the filler does now. `ended`: the film failed or was cancelled (the intro / ad stops, the message shows).
 * `stage` (DECISIONS 2026-12-12 night, item 12): while the INTRO plays it is never cut (the film, if ready, follows at
 * its end: see `fillerOnEnded`); during the AD the film takes over as soon as it is ready. Without `stage` (no ad
 * sequence) the old rule holds: switch as soon as the film is ready.
 */
export function fillerAction(o: { filler: boolean; phase: IntroPhase; filmReady: boolean; ended: boolean; tried: boolean; stage?: FillerStage }): FillerAction {
  if (!o.filler) return 'none';
  if (o.ended) return o.phase === 'intro' ? 'stop' : 'none';
  if (o.phase === 'idle') return o.tried ? (o.filmReady ? 'switch' : 'none') : 'start';
  if (o.phase === 'intro') return o.filmReady && o.stage !== 'intro' ? 'switch' : 'loop';
  return 'none';
}

/**
 * The waiting sequence (DECISIONS 2026-12-12 night, item 12): after "Start generating" the watch page plays the AIKONIC
 * intro ONCE, then the "YOUR AD HERE" clip on loop until the film's first segment is ready, then the film (no second
 * intro). Both play in the same overlay <video> (its `src` changes at the intro's end), so the autoplay unlock, the
 * muted state with its Unmute button, box fullscreen and the iPhone's native player carry over. No ad clip (an older
 * server, not imported, or it failed to load): the intro loops as before.
 */
export type FillerStage = 'intro' | 'ad';

/** The clip in the overlay element now. */
export function fillerSrc(o: { stage: FillerStage; introSrc: string | null; adSrc: string | null }): string | null {
  return o.stage === 'ad' && o.adSrc ? o.adSrc : o.introSrc;
}

/** Whether the overlay element loops: the ad always; the intro only as the fallback (no ad) while nothing is ready. */
export function fillerLoops(o: { filler: boolean; filmReady: boolean; stage: FillerStage; hasAd: boolean }): boolean {
  if (!o.filler || o.filmReady) return false;
  return o.stage === 'ad' ? true : !o.hasAd;
}

/** The intro (or a non-looping clip) ended: go on to the ad while the film is not ready, else to the film. */
export function fillerOnEnded(o: { filler: boolean; filmReady: boolean; stage: FillerStage; hasAd: boolean }): 'ad' | 'film' {
  return o.filler && !o.filmReady && o.stage === 'intro' && o.hasAd ? 'ad' : 'film';
}

/** A media element as far as autoplay is concerned. */
export type Playable = { muted: boolean; play(): Promise<void> | undefined };
export type AutoplayResult = 'sound' | 'muted' | 'blocked';
/**
 * Autoplay with sound first; a refusal (no user gesture) falls back to muted autoplay (an obvious Unmute button then
 * shows); a second refusal leaves the big Play button. `wantSound=false` (the viewer muted) goes muted at once.
 */
export async function autoplay(el: Playable, wantSound = true): Promise<AutoplayResult> {
  if (wantSound) {
    el.muted = false;
    try {
      await el.play();
      return 'sound';
    } catch {
      /* not allowed with sound: try muted */
    }
  }
  el.muted = true;
  try {
    await el.play();
    return 'muted';
  } catch {
    return 'blocked';
  }
}

/** Captions (owner requirement 2026-12-12): on by default; the viewer's CC choice is kept in this browser. */
export const CC_KEY = 'aikonic.cc';
export function captionsOn(stored: string | null): boolean {
  return stored !== '0';
}
export type CaptionCue = { startMs: number; endMs: number; text: string };
/** Only well-formed cues (an older server sends none: no captions, no error). */
export function cleanCues(raw: unknown): CaptionCue[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c): c is CaptionCue =>
      !!c && typeof c === 'object' && Number.isFinite((c as CaptionCue).startMs) && Number.isFinite((c as CaptionCue).endMs) && (c as CaptionCue).endMs > (c as CaptionCue).startMs && typeof (c as CaptionCue).text === 'string' && (c as CaptionCue).text.trim() !== '',
  );
}
/** A stable signature: cues are rebuilt only when the list really changed. */
export function cuesKey(cues: CaptionCue[]): string {
  return cues.map((c) => `${c.startMs}-${c.endMs}-${c.text.length}`).join('|');
}
