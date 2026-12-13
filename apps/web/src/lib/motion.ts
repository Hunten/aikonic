/** JS side of `prefers-reduced-motion` (the CSS side is the media block in styles.css). */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}
