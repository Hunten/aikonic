import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * WCAG 2.x contrast for every text/background pair the UI uses (A2). Reads the palette from the single source,
 * the @theme block of apps/web/src/styles.css. Exits 1 when normal text is under 4.5:1, or large text / control
 * borders / focus ring are under 3:1. Semi-transparent colours are composited over what is under them.
 */
const css = readFileSync(fileURLToPath(new URL('../apps/web/src/styles.css', import.meta.url)), 'utf8');
const theme = /@theme\s*{([\s\S]*?)\n}/.exec(css)?.[1] ?? '';
const tok: Record<string, string> = {};
for (const m of theme.matchAll(/--color-([a-z-]+):\s*(#[0-9a-fA-F]{3,8})/g)) tok[m[1]!] = m[2]!;
const need = ['bg', 'surface', 'raised', 'line', 'field', 'ink', 'muted', 'red', 'red-hover', 'red-text', 'ok', 'warn', 'bad', 'glow', 'flip', 'flip-end', 'scrim', 'menu-line', 'rule'];
for (const k of need) if (!tok[k]) throw new Error(`token --color-${k} missing in styles.css @theme`);

type RGBA = [number, number, number, number];
function parse(hex: string): RGBA {
  let h = hex.replace('#', '');
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}
/** Colour `top` (may be translucent) over an opaque `under`. */
function over(top: string, under: string): string {
  const [r, g, b, a] = parse(top);
  const [R, G, B] = parse(under);
  const mix = (x: number, y: number) => Math.round(x * a + y * (1 - a));
  return `#${[mix(r, R), mix(g, G), mix(b, B)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
function lum(hex: string): number {
  const [r, g, b] = parse(hex).map((v, i) => (i < 3 ? v / 255 : v)) as RGBA;
  const f = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function ratio(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const t = tok as Record<(typeof need)[number], string>;
const fieldBg = over('#000c', t.bg); // .field / idea input background (#000c over the page)
const ghostBg = over('#000b', t.bg); // ghost button and language select
const pressed = '#2a0d12'; // checked radio card, danger hover
type Kind = 'text' | 'large' | 'ui';
const pairs: [string, string, string, Kind][] = [];
const add = (name: string, fg: string, bg: string, kind: Kind) => pairs.push([name, fg, bg, kind]);

for (const [bn, bg] of [['bg', t.bg], ['surface', t.surface], ['raised', t.raised], ['field bg', fieldBg], ['pressed', pressed]] as const) {
  add(`ink on ${bn}`, t.ink, bg, 'text');
  add(`muted on ${bn}`, t.muted, bg, 'text');
}
for (const [bn, bg] of [['bg', t.bg], ['surface', t.surface], ['raised', t.raised]] as const) {
  add(`red-text on ${bn}`, t['red-text'], bg, 'text');
  add(`ok on ${bn}`, t.ok, bg, 'text');
  add(`warn on ${bn}`, t.warn, bg, 'text');
  add(`bad on ${bn}`, t.bad, bg, 'text');
}
add('bad on pressed (danger hover)', t.bad, pressed, 'text');
add('ink on red (primary button)', t.ink, t.red, 'text');
add('ink on red-hover (primary hover)', t.ink, t['red-hover'], 'text');
add('ink on ghost bg (ghost button, language select)', t.ink, ghostBg, 'text');
add('placeholder #b9afad on field bg', '#b9afad', fieldBg, 'text');
add('site footer: copyright line (ink) on bg', t.ink, t.bg, 'text');
add('site footer: notice and credits (muted, 13 px) on bg', t.muted, t.bg, 'text');
add('red display type >= 24 px on bg (wordmark)', t.red, t.bg, 'large');
for (const [bn, bg] of [['bg', t.bg], ['surface', t.surface], ['raised', t.raised], ['field bg', fieldBg]] as const) {
  add(`field border on ${bn}`, t.field, bg, 'ui');
}
add('ghost / select border #fff6 on bg', over('#ffffff66', t.bg), t.bg, 'ui');
add('idea input border #fff8 on field bg (template)', over('#ffffff88', fieldBg), fieldBg, 'ui');
add('checked radio border (red) on pressed', t.red, pressed, 'ui');
add('red button fill on bg', t.red, t.bg, 'ui');
add('focus ring #fff on bg', t.ink, t.bg, 'ui');
add('focus ring #fff on red', t.ink, t.red, 'ui');
add('progress bar red on track #1f1a19', t.red, '#1f1a19', 'ui');

// Template pages (Monetising, My episodes). Photos can be any colour: the worst case is a white pixel under the scrim.
const chain = (base: string, ...layers: string[]) => layers.reduce((under, top) => over(top, under), base);
// Monetising card front, top-left where the text sits: photo (white) -> red glow #e50f2a66 -> scrim top #080304b3.
const monFront = chain('#ffffff', '#e50f2a66', '#080304b3');
add('monetising card title (ink) over scrim on a white photo pixel', t.ink, monFront, 'text');
add('monetising card text (ink 92 %) over scrim on a white photo pixel', over('#ffffffeb', monFront), monFront, 'text');
// Right side of a card: no red glow there, only the scrim over the photo (the lighter worst case).
const monPlain = chain('#ffffff', '#080304b3');
add('monetising card text (ink 92 %) over scrim only, white photo pixel', over('#ffffffeb', monPlain), monPlain, 'text');
for (const [bn, bg] of [['flip', t.flip], ['flip-end', t['flip-end']]] as const) add(`flip-card back text (ink) on ${bn}`, t.ink, bg, 'text');
add('lobby Open link (ghost #000b) on flip back', t.ink, over('#000b', t.flip), 'text');
add('ghost border #fff6 on flip back', over('#ffffff66', t.flip), t.flip, 'ui');
// Hero title, large: white photo -> #3a040c33 -> radial #080304b3 -> bottom fade (about #080304ab where the h1 sits).
add('hero h1 (large) over the hero scrim on a white photo pixel', t.ink, chain('#ffffff', '#3a040c33', '#080304b3', '#080304ab'), 'large');
// Lobby poster tile: worst case = the red glow centre under the bottom scrim where title (~70 %) and meta (~80 %) sit.
const tileTitleBg = over('#000000bb', t.red);
const tileMetaBg = over('#000000e6', t.red);
add('tile title (ink, Anton >= 20 px) over red glow + scrim', t.ink, tileTitleBg, 'large');
add('tile meta / progress text (muted) over red glow + scrim', t.muted, tileMetaBg, 'text');
add('tile progress text (ink) over red glow + scrim', t.ink, tileMetaBg, 'text');
const chip = over('#000c', t.red); // status badge / playable chip on #000c over the glow
for (const [n, c] of [['ink', t.ink], ['ok', t.ok], ['warn', t.warn], ['bad', t.bad], ['red-text', t['red-text']], ['muted', t.muted]] as const) {
  add(`tile badge ${n} on #000c over red glow`, c, chip, 'text');
}
add('failed note border (bad) on raised', t.bad, t.raised, 'ui');

// Watch page (PLAN-WATCH W9). Worst frame = a white pixel under the scrim; every text/control over the picture sits on it.
const scrimWhite = over(t.scrim, '#ffffff');
add('watch: info / times / note text (ink) on scrim over a white frame', t.ink, scrimWhite, 'text');
add('watch: icon buttons (ink) on their scrim circle over a white frame', t.ink, scrimWhite, 'ui');
add('watch: list panel text (ink) on surface', t.ink, t.surface, 'text');
add('watch: list panel sub line (muted) on surface', t.muted, t.surface, 'text');
add('watch: list panel border (field) on surface', t.field, t.surface, 'ui');
add('watch: current list item border (red) on surface', t.red, t.surface, 'ui');
add('watch: red played zone on the bar track (bg strip)', t.red, t.bg, 'ui');
add('watch: ready zone (muted) on the bar track (bg strip)', t.muted, t.bg, 'ui');
add('watch: knob (ink) on red played zone', t.ink, t.red, 'ui');
add('watch: knob ring (bg) on ready zone (muted)', t.bg, t.muted, 'ui');
add('more: "Coming soon" chip text (warn) on chip bg (bg)', t.warn, t.bg, 'text');
add('more: "Coming soon" chip border (warn) on bg', t.warn, t.bg, 'ui');
add('more: tag text (ink) on chip bg (bg)', t.ink, t.bg, 'text');
add('more: card title (ink) / genre (muted) on page bg', t.muted, t.bg, 'text');
add('burger panel text (ink) on surface', t.ink, t.surface, 'text');
add('burger panel border (menu-line) on surface', over(t['menu-line'], t.surface), t.surface, 'ui');
add('burger panel border (menu-line) against the page bg', over(t['menu-line'], t.bg), t.bg, 'ui');

// Nav redesign (DECISIONS "ierarhia butoanelor"): panel rows, current-page bar, RO|EN toggle, Sign out; limit note.
for (const [bn, bg] of [['bg', t.bg], ['surface', t.surface], ['raised', t.raised]] as const) {
  add(`nav row / RO|EN / Sign out text (muted) on ${bn}`, t.muted, bg, 'text');
  add(`nav row current / active language (ink) on ${bn}`, t.ink, bg, 'text');
}
add('nav current-page bar (red) on surface', t.red, t.surface, 'ui');
add('nav current underline (red) on bg', t.red, t.bg, 'ui');
add('nav chevron (muted) on surface', t.muted, t.surface, 'ui');
add('nav "New film" text (ink) on red', t.ink, t.red, 'text');
add('limit note text (ink) on surface', t.ink, t.surface, 'text');
add('limit note bar (warn) on surface', t.warn, t.surface, 'ui');
// --color-rule: decorative row separators (not required to reach 3:1; the rows are also separated by spacing).

const min: Record<Kind, number> = { text: 4.5, large: 3, ui: 3 };
let failed = 0;
const w = Math.max(...pairs.map((p) => p[0].length));
for (const [name, fg, bg, kind] of pairs) {
  const r = ratio(fg, bg);
  const ok = r >= min[kind];
  if (!ok) failed++;
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${name.padEnd(w)}  ${fg} on ${bg}  ${r.toFixed(2)}:1  (min ${min[kind]}, ${kind})`);
}
console.log(`\n${pairs.length} pairs, ${failed} below the minimum.`);
console.log(`For the record: template red ${t.red} as small text on ${t.bg} = ${ratio(t.red, t.bg).toFixed(2)}:1 (not used for text under 24 px).`);
process.exit(failed > 0 ? 1 : 0);
