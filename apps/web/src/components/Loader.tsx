import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { browserClockDeps, runLoaderClock } from '../lib/loaderClock';
import { LOADER_FADE_MS, LOADER_SEEN_PREFIX, shouldShowLoader } from '../lib/logo';
import { prefersReducedMotion } from '../lib/motion';
import { LogoSvg, type LogoHandle } from './Logo';

/** True while the intro loader covers the page (the nav logo starts looping when it ends, as in the template). */
const LoaderContext = createContext(false);
export const useLoaderActive = () => useContext(LoaderContext);

/** In-memory copy, so a blocked sessionStorage cannot make the loader replay on every route change. */
const seenInMemory = new Set<string>();

function seen(key: string): boolean {
  if (seenInMemory.has(key)) return true;
  try {
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function markSeen(key: string): void {
  seenInMemory.add(key);
  try {
    sessionStorage.setItem(key, '1');
  } catch {
    // storage blocked: the in-memory copy covers this page load
  }
}

/**
 * Template intro: full-screen #080304, the big logo plays 0-2.1 s, holds, fades at 2.9 s. Once per browser session
 * per route (/login, /). It runs while the session check is still pending underneath. aria-hidden, never focusable;
 * any key or pointer press ends it, and the key is not swallowed, so it still reaches the autofocused field.
 */
export function LoaderProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const [state, setState] = useState<{ path: string; fading: boolean } | null>(null);
  const logo = useRef<LogoHandle>(null);
  // The route on screen when the loader ends gets the flag (a cold visit to / redirects to /login under it).
  const currentPath = useRef(pathname);
  currentPath.current = pathname;

  useEffect(() => {
    if (state) return;
    if (shouldShowLoader(pathname, prefersReducedMotion(), seen)) setState({ path: pathname, fading: false });
  }, [pathname, state]);

  const end = useCallback(() => {
    setState((s) => {
      if (!s || s.fading) return s;
      markSeen(LOADER_SEEN_PREFIX + currentPath.current);
      return { ...s, fading: true };
    });
  }, []);

  const active = state !== null;
  const fading = state?.fading ?? false;
  useEffect(() => {
    if (!active || fading) return;
    // Animation and end share one clock that starts at the loader's first frame (see runLoaderClock).
    const stop = runLoaderClock(browserClockDeps(), (t) => logo.current?.frame(t), end);
    // keydown and pointerdown, plus beforeinput for text that arrives without a key event (IME, paste, dictation).
    const events = ['keydown', 'pointerdown', 'beforeinput'] as const;
    for (const ev of events) window.addEventListener(ev, end, true);
    return () => {
      stop();
      for (const ev of events) window.removeEventListener(ev, end, true);
    };
  }, [active, fading, end]);

  useEffect(() => {
    if (!fading) return;
    const t = window.setTimeout(() => setState(null), LOADER_FADE_MS);
    return () => window.clearTimeout(t);
  }, [fading]);

  return (
    <LoaderContext.Provider value={active && !fading}>
      {children}
      {active ? (
        <div id="ld" className={fading ? 'out' : undefined} aria-hidden="true" data-testid="loader">
          <div>
            <LogoSvg ref={logo} initial={0} />
          </div>
        </div>
      ) : null}
    </LoaderContext.Provider>
  );
}
