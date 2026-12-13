import { LOADER_END_SEC, LOGO_PLAY_SEC } from './logo';

/** Browser timing functions, injected so the clock is unit-tested without a DOM. */
export type ClockDeps = {
  raf: (cb: (now: number) => void) => number;
  cancelRaf: (id: number) => void;
  setTimer: (cb: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
};

export const browserClockDeps = (): ClockDeps => ({
  raf: (cb) => window.requestAnimationFrame(cb),
  cancelRaf: (id) => window.cancelAnimationFrame(id),
  setTimer: (cb, ms) => window.setTimeout(cb, ms),
  clearTimer: (id) => window.clearTimeout(id),
});

/**
 * One clock for the intro animation and its end, as in the template: time 0 is the loader's first animation frame,
 * the logo plays 0-2.1 s and the loader ends at 2.9 s on that same clock, however late the app mounted
 * (REVIEW-THEME finding 1: the end used to count from navigation start, so a slow first load faded before the logo
 * formed). A timer backs the frame loop up, because frames stop in hidden tabs: it is armed at mount and re-armed
 * from the first frame. Returns a stop function.
 */
export function runLoaderClock(deps: ClockDeps, onFrame: (t: number) => void, onEnd: () => void): () => void {
  const endMs = LOADER_END_SEC * 1000;
  let start: number | null = null;
  let done = false;
  let raf = 0;
  const finish = () => {
    if (done) return;
    done = true;
    deps.cancelRaf(raf);
    deps.clearTimer(timer);
    onEnd();
  };
  // No frame yet (hidden tab): end after the full time from mount, nothing was painted anyway.
  let timer = deps.setTimer(finish, endMs);
  const tick = (now: number) => {
    if (done) return;
    if (start === null) {
      start = now;
      deps.clearTimer(timer);
      timer = deps.setTimer(finish, endMs);
    }
    const t = (now - start) / 1000;
    onFrame(Math.min(t, LOGO_PLAY_SEC));
    if (t >= LOADER_END_SEC) finish();
    else raf = deps.raf(tick);
  };
  raf = deps.raf(tick);
  return () => {
    done = true;
    deps.cancelRaf(raf);
    deps.clearTimer(timer);
  };
}
