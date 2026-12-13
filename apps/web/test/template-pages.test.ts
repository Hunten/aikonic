import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { monEn } from '../src/lib/i18n/mon.en';
import { monRo } from '../src/lib/i18n/mon.ro';
import { MON_BRANDS, MON_VIEWERS, monKey } from '../src/lib/monetising';
import { glowX, libraryEmptyKey, needsShotRetry } from '../src/pages/Lobby';
import { assetFileName, chunkFileName, isPrivateAsset, isPrivateChunk, privateOutDir } from '../private-build.ts';

/** Monetising concept page + My episodes on the template (DECISIONS "Cerințe noi", 2026-12-12). */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const PUB = fileURLToPath(new URL('../public/', import.meta.url));
const PRIV = fileURLToPath(new URL('../src/private-assets/monetising/', import.meta.url));
const TEMPLATE = join(homedir(), 'Downloads', 'monetising-4.html');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(tsx?|css)$/.test(f) ? [p] : [];
  });
}

describe('monetising page', () => {
  it('/monetising and /lobby are inside RequireAuth (site login), never reachable with the admin session alone', () => {
    const main = readFileSync(join(SRC, 'main.tsx'), 'utf8');
    const guarded = main.indexOf('<RequireAuth />');
    expect(guarded).toBeGreaterThan(-1);
    expect(main.indexOf('path="monetising"')).toBeGreaterThan(guarded);
    expect(main.indexOf('path="lobby"')).toBeGreaterThan(guarded);
    expect(main).not.toMatch(/path="\/monetising"/);
  });

  it('nav has the Monetising link for signed-in pages only (not on the minimal login/admin nav)', () => {
    const ui = readFileSync(join(SRC, 'components', 'ui.tsx'), 'utf8');
    // Redesigned nav (DECISIONS "ierarhia butoanelor"): the rows (incl. Monetising) render only when `full`.
    expect(ui).toMatch(/const full = variant !== 'minimal';/);
    expect(ui).toMatch(/\{ to: '\/monetising', label: t\('nav\.monetising'\) \}/);
    expect(ui).toMatch(/\{full \? \(\s*<>\s*<ul className="nav-rows">/);
    expect(en['nav.monetising']).toBe('Monetising');
    expect(ro['nav.monetising']).toBe('Monetizare');
  });

  it('9 cards (4 viewers, 5 brands) with local, resized AVIF images; hero in two sizes', () => {
    const cards = [...MON_VIEWERS, ...MON_BRANDS];
    expect(MON_VIEWERS).toHaveLength(4);
    expect(MON_BRANDS).toHaveLength(5);
    for (const c of cards) {
      // Imported from src/private-assets (built to dist-private, served to a site session only: REVIEW-PAGES 2).
      expect(c.img, c.id).toMatch(/\/src\/private-assets\/monetising\/[a-z-]+\.avif$/);
      const size = statSync(join(PRIV, basename(c.img))).size;
      expect(size, c.img).toBeGreaterThan(2000);
      expect(size, c.img).toBeLessThan(60_000);
      for (const part of ['title', 'short', 'long'] as const) {
        expect(monEn[monKey(c, part)], `${c.id}.${part}`).toBeTruthy();
        expect(monRo[monKey(c, part)], `${c.id}.${part}`).toBeTruthy();
      }
    }
    for (const h of ['hero-1600.avif', 'hero-800.avif']) expect(statSync(join(PRIV, h)).size).toBeLessThan(80_000);
    // AVIF signature ("ftypavif" at byte 4).
    expect(readFileSync(join(PRIV, 'ads.avif')).subarray(4, 12).toString('latin1')).toBe('ftypavif');
  });

  it('no remote image or font: nothing in src points at img.magnific.com or another http(s) asset (CSP stays self)', () => {
    for (const f of files(SRC)) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/magnific\.com|freepik\.com|fonts\.googleapis/);
      expect(code, f).not.toMatch(/url\(\s*['"]?https?:/);
      expect(code, f).not.toMatch(/src=["'{`]+https?:/);
    }
  });

  it('stays a concept page: the note and the photo credit are there, no price, no buy/pay button text', () => {
    expect(Object.keys(monRo).sort()).toEqual(Object.keys(monEn).sort());
    for (const [k, v] of Object.entries(monRo)) expect(v.trim(), k).not.toBe('');
    expect(monEn['mon.footer']).toContain('Concept page');
    expect(monEn['mon.footer']).toContain('Stock images: Magnific / Freepik');
    expect(monRo['mon.footer']).toContain('Pagină de concept');
    expect(monRo['mon.footer']).toContain('Magnific / Freepik');
    // Lazy: the page and its texts are their own chunk, imported only by the page.
    expect(readFileSync(join(SRC, 'main.tsx'), 'utf8')).toMatch(/lazy\(\(\) =>\s*import\('\.\/pages\/Monetising'\)/);
    const page = readFileSync(join(SRC, 'pages', 'Monetising.tsx'), 'utf8');
    expect(page).not.toMatch(/<button|<form|<Button|href=/);
    for (const [k, v] of Object.entries(monEn)) expect(v, k).not.toMatch(/[$€£]|\bbuy now\b|\bsubscribe now\b/i);
  });

  it('EN texts are the template text (brand written AIKONIC, as everywhere in the app)', () => {
    const en = monEn;
    expect(en['mon.title']).toBe('Ways to earn');
    expect(en['mon.viewers']).toBe('From viewers');
    expect(en['mon.brands']).toBe('From brands');
    expect(en['mon.brandsNote']).toBe('Sponsorship and placement must be disclosed.');
    expect(en['mon.subscription.short']).toBe('Watch the library, with or without ads.');
    expect(en['mon.ads.short']).toBe('Before and during the film, 10–15 seconds.');
  });

  // The owner's file lives outside the repo; checked where it exists (on the owner's Mac).
  it.skipIf(!existsSync(TEMPLATE))('every EN card text appears verbatim in the owner template', () => {
    const tpl = readFileSync(TEMPLATE, 'utf8').replace(/data:[^)"']+/g, '');
    for (const c of [...MON_VIEWERS, ...MON_BRANDS]) {
      for (const part of ['title', 'short', 'long'] as const) {
        const text = monEn[monKey(c, part)].replace('AIKONIC', 'Aikonic');
        expect(tpl.includes(text), `${c.id}.${part}`).toBe(true);
      }
    }
  });
});

describe('flip cards and the lobby tiles', () => {
  const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
  it('flip on hover (pointer devices only), on keyboard focus, on tap; no motion with reduced motion', () => {
    expect(css).toMatch(/@media \(hover: hover\) {\s*\.flip:hover \.fl/);
    expect(css).toMatch(/\.flip\[data-flipped\] \.fl,\s*\.flip:focus-visible \.fl,\s*\.flip:has\(:focus-visible\) \.fl/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) {[^}]*\*::after {\s*animation: none !important;\s*transition: none !important;/);
    // The back is not clickable while it faces away (the lobby's Open link lives there).
    expect(css).toMatch(/\.k {[^}]*pointer-events: none;/);
  });

  it('tile glow position is stable per episode and inside the template range (20-84 %)', () => {
    const id = '2ee911df-d920-4613-a8a4-a651df0038fc';
    expect(glowX(id)).toBe(glowX(id));
    for (const x of ['a', 'b', id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'].map(glowX)) {
      const n = Number(x.replace('%', ''));
      expect(n).toBeGreaterThanOrEqual(20);
      expect(n).toBeLessThan(85);
    }
  });
});

describe('REVIEW-PAGES item 2: the Monetising text and images are not public files', () => {
  it('nothing of the page is in public/ and nothing in src points at /monetising/ or public paths for it', () => {
    expect(existsSync(join(PUB, 'monetising'))).toBe(false);
    for (const f of files(SRC)) expect(readFileSync(f, 'utf8'), f).not.toMatch(/url\(\/monetising\/|['"]\/monetising\/[a-z-]+\.avif/);
    // The hero (shared by My episodes and Monetising) is imported relative, so the build hashes it into dist-private.
    const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
    expect(css).toContain('url(./private-assets/monetising/hero-1600.avif)');
    expect(css).toContain('url(./private-assets/monetising/hero-800.avif)');
  });

  it('the build sends the Monetising chunk (page, EN/RO strings, card data) and the private images to private/', () => {
    const root = '/x/apps/web';
    expect(chunkFileName({ moduleIds: [`${root}/src/pages/Monetising.tsx`, `${root}/src/lib/i18n/mon.en.ts`] })).toBe('private/[name]-[hash].js');
    expect(isPrivateChunk([`${root}/src/lib/i18n/mon.ro.ts?v=1`])).toBe(true);
    expect(isPrivateChunk([`${root}/src/lib/monetising.ts`])).toBe(true);
    expect(chunkFileName({ moduleIds: [`${root}/src/pages/Admin.tsx`] })).toBe('assets/[name]-[hash].js');
    expect(chunkFileName({ moduleIds: [`${root}/src/components/Player.tsx`] })).toBe('assets/[name]-[hash].js');
    expect(assetFileName({ originalFileNames: ['src/private-assets/monetising/ads.avif'] })).toBe('private/[name]-[hash][extname]');
    expect(isPrivateAsset(['apps/web/src/private-assets/monetising/hero-800.avif'])).toBe(true);
    expect(assetFileName({ originalFileNames: ['src/styles.css'] })).toBe('assets/[name]-[hash][extname]');
    expect(assetFileName({})).toBe('assets/[name]-[hash][extname]');
    expect(privateOutDir('/a/b/dist')).toBe('/a/b/dist-private');
    // The config uses them, plus the plugin that moves private/ out of the public build.
    const cfg = readFileSync(fileURLToPath(new URL('../vite.config.ts', import.meta.url)), 'utf8');
    expect(cfg).toMatch(/chunkFileNames: chunkFileName, assetFileNames: assetFileName/);
    expect(cfg).toContain('movePrivateOutput()');
    // Only the Monetising page imports these modules (otherwise their text would land in a shared public chunk).
    for (const f of files(SRC)) {
      if (/pages\/Monetising\.tsx$|lib\/monetising\.ts$|i18n\/mon\.(en|ro)\.ts$/.test(f)) continue;
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/from ['"][^'"]*(lib\/monetising|i18n\/mon\.(en|ro)|\/mon\.(en|ro))['"]/);
      expect(code, f).not.toMatch(/import\(['"]\.\/pages\/Monetising['"]\)(?![\s\S]{0,40}then)/);
    }
  });
});

describe('REVIEW-PAGES items 4-6: lobby failed shot, Romanian wording, empty states', () => {
  it('a failed shot is flagged on the tile (EN/RO)', () => {
    expect(needsShotRetry({ status: 'GENERATING', shotsFailed: 1 })).toBe(true);
    expect(needsShotRetry({ status: 'PAUSED_USER', shotsFailed: 2 })).toBe(true);
    expect(needsShotRetry({ status: 'GENERATING', shotsFailed: 0 })).toBe(false);
    expect(needsShotRetry({ status: 'FAILED', shotsFailed: 1 })).toBe(false); // its badge already says Failed
    expect(needsShotRetry({ status: 'CANCELLED', shotsFailed: 1 })).toBe(false);
    expect(en['lobby.shotFailedChip']).toMatch(/failed/i);
    expect(ro['lobby.shotFailedChip']).toMatch(/eșuat/);
    const lobby = readFileSync(join(SRC, 'pages', 'Lobby.tsx'), 'utf8');
    expect(lobby).toContain("t('lobby.shotFailedChip')");
  });

  it('Romanian: counts never agree wrongly ("1 eșuate"), consistent nouns, clearer date and concept wording', () => {
    const fill = (s: string, n: number) => s.replaceAll(/\{\w+\}/g, String(n));
    for (const n of [1, 2, 21]) {
      expect(fill(ro['lobby.shotsFailed'], n)).toBe(`, eșuate: ${n}`);
      expect(fill(ro['episode.steps'], n)).not.toMatch(new RegExp(`${n} eșua`));
    }
    expect(ro['lobby.library']).toBe('Bibliotecă');
    expect(ro['lobby.created']).toBe('Creat la {date}');
    expect(en['lobby.created']).toBe('Created {date}');
    expect(monRo['mon.series.short']).toBe('Episoade sau seriale întregi dedicate unui brand, plătite de client.');
    expect(Object.keys(ro).sort()).toEqual(Object.keys(en).sort());
  });

  it('empty states: nothing while loading; the library text only when there is nothing at all, never about a queue', () => {
    expect(libraryEmptyKey(false, 0)).toBeNull();
    expect(libraryEmptyKey(true, 0)).toBe('lobby.libraryEmpty');
    expect(libraryEmptyKey(true, 1)).toBeNull();
    for (const dict of [en, ro] as Record<string, string>[]) expect(dict['lobby.libraryEmpty']).not.toMatch(/queue|coad/i);
    const lobby = readFileSync(join(SRC, 'pages', 'Lobby.tsx'), 'utf8');
    // In the works empty text only after the first load (`data`).
    expect(lobby).toMatch(/\) : data \? \(\s*<p className="lobby-empty">\{t\('lobby.nowEmpty'\)\}/);
  });
});

