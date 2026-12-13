import { describe, expect, it } from 'vitest';
import { availableEnd, barZones, blockingShot, chooseEngine, clampSeek, clock, END_STALL_MS, fileFinished, fileOverlay, fileTimeline, isAtEnd, isFinished, mediaEndMs, overlayState, remainingMs, SKIP_MS, skipTarget } from '../src/lib/player';

describe('player logic (PLAN-PHASE3 E1-E3)', () => {
  it('engine choice: hls.js with MSE, native without (iPhone), ?player=native forces native', () => {
    expect(chooseEngine({ mse: true, nativeHls: false, forceNative: false })).toBe('hls.js');
    expect(chooseEngine({ mse: true, nativeHls: true, forceNative: false })).toBe('hls.js');
    expect(chooseEngine({ mse: false, nativeHls: true, forceNative: false })).toBe('native');
    expect(chooseEngine({ mse: true, nativeHls: true, forceNative: true })).toBe('native');
    expect(chooseEngine({ mse: true, nativeHls: false, forceNative: true })).toBe('none');
    expect(chooseEngine({ mse: false, nativeHls: false, forceNative: false })).toBe('none');
  });

  it('bar zones: played, available, generating sum to 1 on the expected scale', () => {
    expect(barZones({ expectedMs: 60_000, availableMs: 15_000, playedMs: 6000 })).toEqual({ played: 0.1, available: 0.15, generating: 0.75 });
    expect(barZones({ expectedMs: 60_000, availableMs: 60_000, playedMs: 60_000 })).toEqual({ played: 1, available: 0, generating: 0 });
    // Played never exceeds available; available above expected widens the scale.
    expect(barZones({ expectedMs: 10_000, availableMs: 5000, playedMs: 9000 }).played).toBe(0.5);
    expect(barZones({ expectedMs: 10_000, availableMs: 20_000, playedMs: 0 }).generating).toBe(0);
  });

  it('seek is clamped to the available end (larger of server and player value)', () => {
    expect(clampSeek(40_000, 15_000)).toBe(14_900);
    expect(clampSeek(-5, 15_000)).toBe(0);
    expect(clampSeek(5000, 15_000)).toBe(5000);
    expect(availableEnd(15_000, 20_000)).toBe(20_000);
  });

  it('overlay states', () => {
    const base = { atAvailableEnd: true, videoEnded: false, ended: false, status: 'GENERATING' };
    expect(overlayState(base)).toBe('generating');
    expect(overlayState({ ...base, atAvailableEnd: false })).toBe('none');
    expect(overlayState({ ...base, status: 'PAUSED_USER' })).toBe('paused');
    expect(overlayState({ ...base, status: 'FAILED' })).toBe('stopped');
    expect(overlayState({ ...base, ended: true, status: 'COMPLETED' })).toBe('none');
    expect(overlayState({ ...base, ended: true, videoEnded: true, status: 'COMPLETED' })).toBe('end');
    expect(isAtEnd(14_600, 15_000)).toBe(true);
    expect(isAtEnd(10_000, 15_000)).toBe(false);
    expect(clock(65_400)).toBe('1:05');
  });

  it('REVIEW-PHASE3 item 1: the end is the media\'s own end, not the playlist sum (60 000 vs 60 370 ms)', () => {
    // Observed: playlist sum 60.000 s, decoded timeline 60.37 s (one discontinuity per shot); the old rule stopped
    // at 60.07 s. The playlist sum must not end the film.
    const real = mediaEndMs(60.37, [60.36, 60.37]);
    expect(real).toBe(60_370);
    const at = (currentMs: number, over: Partial<Parameters<typeof isFinished>[0]> = {}) =>
      isFinished({ videoEnded: false, playlistEnded: true, endOfStream: true, currentMs, mediaEndMs: real, ...over });
    expect(at(60_070)).toBe(false); // where the old rule (playlist sum - 150 ms) cut the film
    expect(at(60_000)).toBe(false);
    expect(at(60_300)).toBe(true); // within two frames of the real end (MSE may stop a few ms short)
    expect(at(60_370)).toBe(true);
    // Not before every segment is appended, not without ENDLIST; the element's own `ended` always ends it.
    expect(at(60_370, { endOfStream: false })).toBe(false);
    expect(at(60_370, { playlistEnded: false })).toBe(false);
    expect(at(10_000, { videoEnded: true })).toBe(true);
    // A 10-minute film with ~100 shots drifting ~46 ms per shot: the last 4-5 s are not cut any more.
    expect(at(600_000, { mediaEndMs: mediaEndMs(604.6, [604.6]) })).toBe(false);
    // Duration NaN / Infinity (live) -> the buffered end.
    expect(mediaEndMs(Number.NaN, [20.16])).toBe(20_160);
    expect(mediaEndMs(Number.POSITIVE_INFINITY, [15.12])).toBe(15_120);
    expect(mediaEndMs(Number.NaN, [])).toBe(0);
  });

  it('REVIEW-PHASE3 item 2: the first non-READY shot, when FAILED, blocks playback and the note says so', () => {
    const s = (seq: number, status: string) => ({ id: `s${seq}`, seq, status });
    expect(blockingShot([s(1, 'READY'), s(2, 'READY'), s(4, 'FAILED'), s(3, 'READY'), s(5, 'VIDEO')])?.id).toBe('s4');
    expect(blockingShot([s(1, 'READY'), s(2, 'VIDEO'), s(3, 'FAILED')])).toBeNull(); // shot 2 still being made
    expect(blockingShot([s(1, 'READY'), s(2, 'READY')])).toBeNull();
    expect(blockingShot([])).toBeNull();
    const base = { atAvailableEnd: true, videoEnded: false, ended: false, status: 'GENERATING' };
    expect(overlayState({ ...base, blocked: true })).toBe('blocked');
    expect(overlayState({ ...base, blocked: false })).toBe('generating');
    expect(overlayState({ ...base, blocked: true, status: 'PAUSED_USER' })).toBe('paused');
  });

  it('REVIEW-PAGES item 1: after a Retry (buffer hole, no BUFFER_EOS) a stall at the real end shows the end card', () => {
    // Observed live: buffered [0.083-20.158] [20.220-60.364], duration 60.369, playback stuck at 60.3036 with
    // `waiting`, readyState 2, `ended` false, no BUFFER_EOS.
    const end = mediaEndMs(60.369331, [20.158, 60.364]);
    expect(end).toBe(60_369);
    const at = (currentMs: number, over: Partial<Parameters<typeof isFinished>[0]> = {}) =>
      isFinished({ videoEnded: false, playlistEnded: true, endOfStream: false, currentMs, mediaEndMs: end, lastFragmentBuffered: true, stalledMs: 1500, ...over });
    expect(at(60_304)).toBe(true);
    // Not before the stall has lasted END_STALL_MS (still playing the last frames).
    expect(at(60_304, { stalledMs: END_STALL_MS - 250 })).toBe(false);
    expect(at(60_304, { stalledMs: END_STALL_MS })).toBe(true);
    // A real mid-film stall: at the hole (20.158) or anywhere before the end -> never finished.
    expect(at(20_158)).toBe(false);
    expect(at(59_000, { stalledMs: 30_000 })).toBe(false);
    // Margin for a different tail: ~200 ms short still ends; 400 ms short does not.
    expect(at(60_169)).toBe(true);
    expect(at(59_969)).toBe(false);
    // Stale end: the SSE says ended but hls.js has not buffered the final playlist's last fragment yet; the element
    // still ends at the old buffered end (50.28 s), so mediaEndMs is that old end and playback waits there.
    expect(at(50_250, { mediaEndMs: mediaEndMs(Number.NaN, [50.281]), lastFragmentBuffered: false })).toBe(false);
    // Without ENDLIST nothing ends by a stall (live film waiting for the next sequence).
    expect(at(60_304, { playlistEnded: false })).toBe(false);
    // Missing inputs keep the old behaviour: no end of stream and no stall info -> not finished.
    expect(isFinished({ videoEnded: false, playlistEnded: true, endOfStream: false, currentMs: 60_304, mediaEndMs: end })).toBe(false);
  });

  it('PLAN-WATCH W4: file source (trailer): no generating, no stall end, ended ends, seek anywhere', () => {
    // Expected = available = duration (element's once known, else the manifest's); no generating zone.
    expect(fileTimeline(60_000, Number.NaN)).toEqual({ expectedMs: 60_000, availableMs: 60_000 });
    expect(fileTimeline(60_000, 60.02)).toEqual({ expectedMs: 60_020, availableMs: 60_020 });
    const t = fileTimeline(60_000, 60);
    expect(barZones({ ...t, playedMs: 45_000 })).toEqual({ played: 0.75, available: 0.25, generating: 0 });
    // A network stall while playing: neutral loading, never generating, never the end.
    const base = { started: true, videoEnded: false, waiting: true, userPaused: false };
    expect(fileOverlay(base)).toBe('loading');
    expect(fileOverlay({ ...base, userPaused: true })).toBe('none');
    expect(fileOverlay({ ...base, waiting: false })).toBe('none');
    expect(fileOverlay({ ...base, started: false })).toBe('none');
    expect(fileOverlay({ ...base, videoEnded: true })).toBe('end');
    expect(fileFinished({ videoEnded: false })).toBe(false);
    expect(fileFinished({ videoEnded: true })).toBe(true);
    // The stall-end rule of the hls source must not apply: a stalled file near its end is not finished.
    expect(fileOverlay({ started: true, videoEnded: false, waiting: true, userPaused: false })).not.toBe('end');
    // Seek anywhere in the file (up to 100 ms before its end), +-10 s through the same clamp.
    expect(clampSeek(45_000, t.availableMs)).toBe(45_000);
    expect(clampSeek(59_990, t.availableMs)).toBe(59_900);
    expect(skipTarget(5000, -SKIP_MS, t.availableMs)).toBe(0);
    expect(skipTarget(20_000, SKIP_MS, t.availableMs)).toBe(30_000);
    expect(skipTarget(55_000, SKIP_MS, t.availableMs)).toBe(59_900);
    // hls source: +10 s never passes what is available.
    expect(skipTarget(10_000, SKIP_MS, 15_000)).toBe(14_900);
    expect(remainingMs(15_000, 60_000)).toBe(45_000);
    expect(remainingMs(61_000, 60_000)).toBe(0);
    expect(clock(remainingMs(15_000, 60_000))).toBe('0:45');
  });
});
