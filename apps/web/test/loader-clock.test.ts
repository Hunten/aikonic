import { describe, expect, it } from 'vitest';
import { runLoaderClock, type ClockDeps } from '../src/lib/loaderClock';
import { LOADER_END_SEC, LOGO_PLAY_SEC, logoFrame } from '../src/lib/logo';

/** A fake browser: virtual time, 60 fps frames (or none, for a hidden tab), timers. */
function fakeBrowser(mountAtMs: number, framesRun = true) {
  let now = mountAtMs;
  let nextId = 1;
  const frames = new Map<number, (t: number) => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const deps: ClockDeps = {
    raf: (cb) => (frames.set(nextId, cb), nextId++),
    cancelRaf: (id) => void frames.delete(id),
    setTimer: (cb, ms) => (timers.set(nextId, { at: now + ms, cb }), nextId++),
    clearTimer: (id) => void timers.delete(id),
  };
  const advanceTo = (endMs: number) => {
    while (now < endMs) {
      now = Math.min(now + 1000 / 60, endMs);
      for (const [id, t] of [...timers]) if (t.at <= now) (timers.delete(id), t.cb());
      if (framesRun) {
        const due = [...frames];
        frames.clear();
        for (const [, cb] of due) cb(now);
      }
    }
  };
  return { deps, advanceTo, now: () => now };
}

describe('intro loader clock (REVIEW-THEME MUST FIX 1)', () => {
  for (const mountAtMs of [50, 800, 1500, 4000]) {
    it(`app mounted ${mountAtMs} ms after navigation: the logo forms before the loader ends`, () => {
      const b = fakeBrowser(mountAtMs);
      let endedAt: number | null = null;
      let lastT = 0;
      runLoaderClock(b.deps, (t) => (lastT = t), () => (endedAt ??= b.now()));
      b.advanceTo(mountAtMs + 10_000);
      expect(endedAt).not.toBeNull();
      // Ends 2.9 s after its own start (first frame <= 1 frame after mount), never earlier.
      const shown = endedAt! - mountAtMs;
      expect(shown).toBeGreaterThanOrEqual(LOADER_END_SEC * 1000);
      expect(shown).toBeLessThan(LOADER_END_SEC * 1000 + 50);
      // The last frame drawn is the fully formed logo: letters visible and slid home.
      expect(lastT).toBe(LOGO_PLAY_SEC);
      const f = logoFrame(lastT);
      expect(f.lettersVisible).toBe(true);
      expect(f.left).toBeCloseTo(0);
      expect(f.right).toBeCloseTo(0);
    });
  }

  it('hidden tab (no frames): the timer still ends it after the full time', () => {
    const b = fakeBrowser(1500, false);
    let endedAt: number | null = null;
    runLoaderClock(b.deps, () => {}, () => (endedAt ??= b.now()));
    b.advanceTo(1500 + 10_000);
    expect(endedAt! - 1500).toBeGreaterThanOrEqual(LOADER_END_SEC * 1000);
    expect(endedAt! - 1500).toBeLessThan(LOADER_END_SEC * 1000 + 50);
  });

  it('ends once; stop() cancels everything', () => {
    const b = fakeBrowser(0);
    let ends = 0;
    runLoaderClock(b.deps, () => {}, () => ends++);
    b.advanceTo(10_000);
    expect(ends).toBe(1);
    const c = fakeBrowser(0);
    let ends2 = 0;
    const stop = runLoaderClock(c.deps, () => {}, () => ends2++);
    c.advanceTo(1000);
    stop();
    c.advanceTo(10_000);
    expect(ends2).toBe(0);
  });
});
