/**
 * AIKONIC logo geometry and timing, ported from the owner's template (`../aikonic/docs/template/aikonic.html`,
 * also `makeLogo()` in `../aikonic/public/app.js`). Path strings and the viewBox are byte-identical to the template.
 * Pure (no DOM), so it is unit-tested in apps/web/test.
 */
export const LOGO_VIEWBOX = '19 -6 376 112';
export const LOGO_PATHS = {
  /** A I K (shifted by translate(23 0), slides in from the O). */
  l: 'M0 100L14 0H40L54 100H33L31.5 80H22.5L21 100ZM24.5 62H29.5L27 30ZM62 0h22v100H62zM92 0h22v38L128 0h23l-19 48 21 52h-23l-16-44v44H92z',
  /** The O. */
  O: 'M172 31C172-11 242-11 242 31V69C242 111 172 111 172 69Z',
  /** The play triangle cut out of the O (spins). */
  p: 'M194.8 28.4Q209.9 43.5 231.5 50.0Q209.9 56.5 194.8 71.6Q201.2 50.0 194.8 28.4Z',
  /** Mirrored K, I, C. */
  r: 'M240 0H262L277 40.5V0H299V100H277L269.3 79.3L261 100H238L258.4 49.6ZM307 0h22v100h-22zM337 0H390V34H369V21H359V79H369V66H390V100H337Z',
} as const;
export const LOGO_CX = 207;
export const LOGO_RED = '#e50f2a';

/** Animation length of one play: 0-1.2 s spin (speed ramps), 1.2-1.4 s rest, 1.4-2.1 s letters slide out. */
export const LOGO_PLAY_SEC = 2.1;
/** The loader holds the formed logo and fades at this time (template: `t<2.9 ? … : end()`). */
export const LOADER_END_SEC = 2.9;
/** Fade-out duration of the loader (template `transition: opacity .5s`). */
export const LOADER_FADE_MS = 500;
/** Nav logo loop: 5 s formed, 2.1 s backwards, 2.1 s forwards. */
export const NAV_LOOP_SEC = 9.2;

export type LogoFrame = { rotate: number; left: number; right: number; lettersVisible: boolean };

/** The template's frame function `t => {…}` as data: triangle rotation (deg) and letter offsets (viewBox units). */
export function logoFrame(t: number): LogoFrame {
  const s = Math.min(t / 1.2, 1);
  const e = s < 0.5 ? 16 * s ** 5 : 1 - (-2 * s + 2) ** 5 / 2;
  const k = Math.min(Math.max((t - 1.4) / 0.7, 0), 1);
  const q = 1 - (1 - k) ** 3;
  return { rotate: e * 1080, left: 170 * (1 - q), right: -167 * (1 - q), lettersVisible: k > 0 };
}

/** Nav loop time -> frame time (template `loop()`: formed, then backwards, then forwards). */
export function navLoopTime(elapsedSec: number): number {
  const t = elapsedSec % NAV_LOOP_SEC;
  return t < 5 ? LOGO_PLAY_SEC : t < 7.1 ? 7.1 - t : t - 7.1;
}

/** Routes that show the loader once per browser session. */
export const LOADER_ROUTES = ['/login', '/'] as const;
export const LOADER_SEEN_PREFIX = 'aik.loader.';

/** Whether the loader plays: only on its routes, never with reduced motion, once per session per route. */
export function shouldShowLoader(pathname: string, reducedMotion: boolean, seen: (key: string) => boolean): boolean {
  if (reducedMotion) return false;
  if (!(LOADER_ROUTES as readonly string[]).includes(pathname)) return false;
  return !seen(LOADER_SEEN_PREFIX + pathname);
}
