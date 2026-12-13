import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';

/**
 * REVIEW-PIPELINE re-check 4: at 375 px, while muted, the absolutely placed Unmute button (x 88-287) covered Share
 * (x 243-287). Unmute is now a flex item of the top row between Back and Share / Close: it can only take the space the
 * row leaves, and its label shortens with the row (full, short, icon only) instead of running under Share.
 * Checked in the pane at 320-430 px (stacked and simulated full screen) and 568-932 px landscape: no overlap between
 * Back, Unmute, Share, Close, Play and the waiting note; the element at each centre is that control.
 */
const WEB = join(__dirname, '..');
const tsx = readFileSync(join(WEB, 'src/components/WatchPlayer.tsx'), 'utf8');
const css = readFileSync(join(WEB, 'src/styles.css'), 'utf8');

/** Every `selector { ... }` block (top level or nested in @media / @container), as declaration maps. */
function rules(selector: string): Record<string, string>[] {
  const re = new RegExp(`(^|[\\n}])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(re)].map((m) =>
    Object.fromEntries(
      m[2]!
        .split(';')
        .map((d) => d.trim())
        .filter((d) => d && !d.startsWith('/*'))
        .map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]),
    ),
  );
}
const one = (selector: string) => {
  const r = rules(selector);
  expect(r, selector).toHaveLength(1);
  return r[0]!;
};
const px = (v: string | undefined) => Number(/^(-?\d+(?:\.\d+)?)px$/.exec(v ?? '')?.[1] ?? NaN);
/** `@container wp-top (max-width: Npx)` blocks, in source order, with the text up to the next query. */
const queries = [...css.matchAll(/@container wp-top \(max-width: (\d+)px\) \{/g)].map((m) => ({ max: Number(m[1]), at: m.index! }));
const block = (i: number) => css.slice(queries[i]!.at, queries[i + 1]?.at ?? css.indexOf('}\n}', queries[i]!.at) + 3);

describe('watch page top row: Unmute never covers Share, Close or Back', () => {
  it('Unmute is rendered inside the top row, between Back and the Share / Close group', () => {
    const top = tsx.indexOf('<div className="wp-top">');
    const unmute = tsx.indexOf('className="wp-unmute"');
    const right = tsx.indexOf('<div className="wp-top-right">');
    const share = tsx.indexOf('wp-sharebtn');
    expect(top).toBeGreaterThan(0);
    expect(unmute).toBeGreaterThan(top);
    expect(right).toBeGreaterThan(unmute);
    expect(share).toBeGreaterThan(right);
    expect(tsx.match(/className="wp-unmute"/g)).toHaveLength(1);
    // the top row holds no closing </div> between its start and Unmute (Unmute is its direct child, not a sibling)
    expect(tsx.slice(top, unmute)).not.toContain('</div>');
    // the accessible name is always the full text, whichever label is visible (label-in-name holds for both)
    expect(tsx.slice(unmute, unmute + 200)).toContain("aria-label={t('player.unmute')}");
    for (const d of [en, ro]) expect(d['player.unmute'].toLowerCase()).toContain(d['player.unmuteShort'].toLowerCase());
  });

  it('Unmute is a shrinkable flex item, never positioned over the row (no rule anywhere gives it a position)', () => {
    const row = one('.wp-top');
    expect(row.display).toBe('flex');
    expect(px(row.gap)).toBeGreaterThan(0);
    expect(row.container).toBe('wp-top / inline-size');
    for (const r of rules('.wp-unmute').concat(rules('.wp:not(:fullscreen) .wp-unmute'))) {
      for (const k of ['position', 'top', 'left', 'right', 'inset', 'z-index']) expect(r[k], k).toBeUndefined();
    }
    const u = rules('.wp-unmute')[0]!;
    expect(u['min-width']).toBe('0');
    expect(u.flex).toBe('0 1 auto');
    expect(u.overflow).toBe('hidden');
    expect(px(u['min-height'])).toBe(44);
    // a label never wraps (the row stays one 44 px line, so the waiting-note band below it stays valid)
    const label = one('.wp-unmute > span');
    expect(label['white-space']).toBe('nowrap');
    expect(label['text-overflow']).toBe('ellipsis');
    expect(one('.wp-unmute .ic').flex).toBe('none');
  });

  it('the label steps down before it would need more room than the row has (320-430 px, stacked and full screen)', () => {
    expect(queries.map((q) => q.max)).toEqual([365, 295]);
    expect(block(0)).toMatch(/\.wp-unmute-long \{\s*display: none;/);
    expect(block(0)).toMatch(/\.wp-unmute-short \{\s*display: inline;/);
    expect(block(1)).toMatch(/\.wp-unmute-short \{\s*display: none;/);
    expect(block(1)).toMatch(/width: 44px;/);
    // Widths measured in the pane (Unmute button incl. icon, padding, border; 600 weight 0.95rem): EN full 199.1,
    // RO full 190.4, EN short 135.6, RO short 108.9. Phones (<= 600 px) show Share as a 44 px icon.
    const item = 44;
    const gap = px(one('.wp-top').gap);
    const need = (unmute: number) => item + gap + unmute + gap + item + px(one('.wp-top-right').gap) + item;
    expect(need(Math.max(199.1, 190.4))).toBeLessThanOrEqual(queries[0]!.max);
    expect(need(Math.max(135.6, 108.9))).toBeLessThanOrEqual(queries[1]!.max);
    expect(need(44)).toBeLessThanOrEqual(320 - 2 * 21); // the narrowest row seen: 278 px at 320 px (stacked)
  });

  it('desktop auto-hide fades the rest of the top row but never Unmute', () => {
    expect(css).toContain(':is(.wp-top > :not(.wp-unmute), .wp-mid, .wp-bar, .wp-shade)');
    expect(css).not.toMatch(/:is\(\.wp-top, /);
  });
});
