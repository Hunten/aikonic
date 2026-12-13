import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * REVIEW-PIPELINE re-check 3: at 375 px with autoplay fully blocked, the intro-filler waiting note lay over the Play
 * button (a tap on its centre hit the note). The note now lives outside the controls layer: below the picture on
 * phones (stacked), and over the picture only in the band between the top row and the top of Play (wide, full screen).
 */
const WEB = join(__dirname, '..');
const tsx = readFileSync(join(WEB, 'src/components/WatchPlayer.tsx'), 'utf8');
const css = readFileSync(join(WEB, 'src/styles.css'), 'utf8');

/** The declarations of the first top-level rule `selector { ... }` after `from` (no nested braces in these rules). */
function rule(selector: string, from = 0): Record<string, string> {
  const re = new RegExp(`(^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = re.exec(css.slice(from));
  if (!m) throw new Error(`no rule ${selector}`);
  return Object.fromEntries(
    m[2]!
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d && !d.startsWith('/*'))
      .map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]),
  );
}
const px = (v: string | undefined) => Number(/^(-?\d+(?:\.\d+)?)px$/.exec(v ?? '')?.[1] ?? NaN);
const narrow = css.indexOf('@media (max-width: 900px)');

describe('intro-filler waiting note never covers Play or Unmute', () => {
  it('is rendered outside the controls layer and the notes stack, in its own live region', () => {
    const layer = tsx.indexOf('<div className="wp-layer">');
    const wait = tsx.indexOf('<div className="wp-wait" aria-live="polite">');
    const bar = tsx.indexOf('<div className="wp-bar">');
    expect(layer).toBeGreaterThan(0);
    expect(wait).toBeGreaterThan(layer);
    expect(bar).toBeGreaterThan(wait);
    // exactly one waiting note, inside .wp-wait (not in .wp-notes, which sits over the picture on phones)
    expect(tsx.match(/wp-wait-note/g)).toHaveLength(1);
    expect(tsx.indexOf('wp-wait-note')).toBeGreaterThan(wait);
    expect(tsx.indexOf('wp-wait-note')).toBeLessThan(bar);
    // the layer closes before .wp-wait opens: depth of <div ...> / </div> between them returns to the layer's parent
    const between = tsx.slice(layer, wait);
    const opens = (between.match(/<div\b/g) ?? []).length;
    const closes = (between.match(/<\/div>/g) ?? []).length;
    expect(closes).toBe(opens);
  });

  it('phones (stacked, not full screen): the note is in the page flow below the picture', () => {
    expect(narrow).toBeGreaterThan(0);
    expect(rule('.wp:not(:fullscreen) .wp-wait', narrow).position).toBe('static');
    const note = rule('.wp:not(:fullscreen) .wp-wait .player-note', narrow);
    expect(note['max-height']).toBe('none');
    expect(note.overflow).toBe('visible');
    // the controls layer covers only the 16:9 picture, so nothing in the flow below it can overlap Play or Unmute
    expect(rule('.wp:not(:fullscreen) .wp-layer', narrow).height).toBe('56.25cqw');
  });

  it('wide and full screen: the note band ends above Play and starts below Unmute / the top row', () => {
    const wait = rule('.wp-wait');
    expect(wait.position).toBe('absolute');
    const play = rule('.wp-play');
    // Play is max(9cqw, 56px) tall and centred, so its top edge is at 50% - max(4.5cqw, 28px)
    expect(play.width).toBe('9cqw');
    expect(px(play['min-height'])).toBe(56);
    expect(rule('.wp-mid').top).toBe('50%');
    const gap = /^calc\(50% \+ max\(4\.5cqw, 28px\) \+ (\d+)px\)$/.exec(wait.bottom ?? '');
    expect(gap, wait.bottom).not.toBeNull();
    expect(Number(gap![1])).toBeGreaterThan(0);
    // a long note scrolls inside the band instead of growing over Play
    const note = rule('.wp-wait .player-note');
    expect(note['max-height']).toBe('100%');
    expect(note.overflow).toBe('auto');
    // the band starts below Unmute and the Back / Close row
    // Unmute is a single-line item of the top row (re-check 4), so it ends where the row ends
    const unmute = rule('.wp-unmute');
    expect(tsx.indexOf('className="wp-unmute"')).toBeGreaterThan(tsx.indexOf('<div className="wp-top">'));
    expect(tsx.indexOf('className="wp-unmute"')).toBeLessThan(tsx.indexOf('<div className="wp-top-right">'));
    expect(px(rule('.wp-top').top) + px(unmute['min-height'])).toBeLessThanOrEqual(px(wait.top));
    expect(px(rule('.wp-top').top) + px(rule('.wp .ib').height)).toBeLessThanOrEqual(px(wait.top));
  });

  it('full screen 320-430 px (portrait and landscape): band bottom < Play top, and the band is not empty', () => {
    const top = px(rule('.wp-wait').top);
    const sizes: [number, number][] = [];
    for (let w = 320; w <= 430; w += 10) sizes.push([w, 568], [w, 932]);
    // phones on their side: 16:9 (568x320) to ~19.5:9 (932x430)
    for (let h = 320; h <= 430; h += 10) sizes.push([Math.round((h * 16) / 9), h], [Math.round((h * 19.5) / 9), h]);
    for (const [w, h] of sizes) {
      const half = Math.max(0.045 * w, 28);
      const playTop = h / 2 - half;
      const bandBottom = h - (h / 2 + half + 8);
      expect(bandBottom, `${w}x${h}`).toBeLessThan(playTop);
      expect(bandBottom - top, `${w}x${h}`).toBeGreaterThan(40); // room for at least one line of the note
    }
  });
});
