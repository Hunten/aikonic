import { forwardRef, useEffect, useId, useImperativeHandle, useRef } from 'react';
import { LOGO_CX, LOGO_PATHS, LOGO_PLAY_SEC, LOGO_RED, LOGO_VIEWBOX, logoFrame, navLoopTime } from '../lib/logo';
import { prefersReducedMotion } from '../lib/motion';

export type LogoHandle = { frame(t: number): void };

/** The template's `make(host, id)`: the SVG plus a frame setter that writes transforms without re-rendering. */
export const LogoSvg = forwardRef<LogoHandle, { initial?: number }>(function LogoSvg({ initial = LOGO_PLAY_SEC }, ref) {
  const id = `lg${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const left = useRef<SVGGElement>(null);
  const right = useRef<SVGGElement>(null);
  const tri = useRef<SVGPathElement>(null);
  const frame = (t: number) => {
    const f = logoFrame(t);
    tri.current?.setAttribute('transform', `rotate(${f.rotate} ${LOGO_CX} 50)`);
    left.current?.setAttribute('transform', `translate(${f.left} 0)`);
    right.current?.setAttribute('transform', `translate(${f.right} 0)`);
    const vis = f.lettersVisible ? 'visible' : 'hidden';
    if (left.current) left.current.style.visibility = vis;
    if (right.current) right.current.style.visibility = vis;
  };
  useImperativeHandle(ref, () => ({ frame }));
  useEffect(() => frame(initial), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <svg className="logo-svg" viewBox={LOGO_VIEWBOX} aria-hidden="true" focusable="false">
      <defs>
        <clipPath id={`${id}l`}>
          <rect x="-200" y="-10" width="393" height="120" />
        </clipPath>
        <clipPath id={`${id}r`}>
          <rect x="223" y="-10" width="400" height="120" />
        </clipPath>
        <mask id={`${id}m`} maskUnits="userSpaceOnUse" x="160" y="-10" width="100" height="120">
          <rect x="160" y="-10" width="100" height="120" fill="#fff" />
          <path ref={tri} d={LOGO_PATHS.p} fill="#000" />
        </mask>
      </defs>
      <g fill={LOGO_RED}>
        <g clipPath={`url(#${id}l)`}>
          <g ref={left}>
            <path transform="translate(23 0)" d={LOGO_PATHS.l} />
          </g>
        </g>
        <g clipPath={`url(#${id}r)`}>
          <g ref={right}>
            <path d={LOGO_PATHS.r} />
          </g>
        </g>
        <path d={LOGO_PATHS.O} mask={`url(#${id}m)`} />
      </g>
    </svg>
  );
});

/**
 * Nav logo (128x38, 104x31 at <= 600 px): formed, then loops as the template (5 s formed, 2.1 s backwards,
 * 2.1 s forwards). `loop=false` (loader still playing) or reduced motion keeps it static.
 */
export function NavLogo({ loop }: { loop: boolean }) {
  const logo = useRef<LogoHandle>(null);
  useEffect(() => {
    if (!loop || prefersReducedMotion()) {
      logo.current?.frame(LOGO_PLAY_SEC);
      return;
    }
    let raf = 0;
    let start: number | null = null;
    const tick = (now: number) => {
      start ??= now;
      logo.current?.frame(navLoopTime((now - start) / 1000));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [loop]);
  return (
    <span className="nav-logo">
      <LogoSvg ref={logo} />
    </span>
  );
}
