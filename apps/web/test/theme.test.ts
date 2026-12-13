import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { wallLayout, WALL_ITEMS } from '../src/lib/home';
import { format, initialLang } from '../src/lib/i18n/core';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { LOADER_SEEN_PREFIX, LOGO_PATHS, LOGO_VIEWBOX, logoFrame, navLoopTime, shouldShowLoader } from '../src/lib/logo';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const TEMPLATE = fileURLToPath(new URL('../../../../aikonic/docs/template/aikonic.html', import.meta.url));

describe('dictionaries', () => {
  it('en and ro have exactly the same keys, none empty', () => {
    expect(Object.keys(ro).sort()).toEqual(Object.keys(en).sort());
    for (const [k, v] of Object.entries(ro)) expect(v.trim(), k).not.toBe('');
    for (const [k, v] of Object.entries(en)) expect(v.trim(), k).not.toBe('');
  });

  it('every placeholder of an English string exists in the Romanian one', () => {
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const k of Object.keys(en) as (keyof typeof en)[]) expect(ph(ro[k]), k).toEqual(ph(en[k]));
  });

  it('Home strings are the template text verbatim', () => {
    expect(en['home.title']).toBe('What do you wish was on tonight?');
    expect(en['home.makeIt']).toBe('Make it now');
    expect(en['home.ideaPlaceholder']).toBe('A heist comedy set in a Transylvanian bakery');
    expect(en['home.lastTitle']).toBe('Now on AIKONIC');
  });

  it('format fills placeholders; initialLang: saved, else browser ro*, else en', () => {
    expect(format('{a} of {b}', { a: 1, b: 2 })).toBe('1 of 2');
    expect(initialLang('ro', ['en-US'])).toBe('ro');
    expect(initialLang('en', ['ro-RO'])).toBe('en');
    expect(initialLang(null, ['ro-RO', 'en'])).toBe('ro');
    expect(initialLang(null, ['en-GB', 'ro'])).toBe('en');
    expect(initialLang('xx', [])).toBe('en');
  });
});

/** Every .tsx file under src. */
function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return p.endsWith('.tsx') ? [p] : [];
  });
}

describe('no user-visible literal in .tsx files', () => {
  it('no JSX text with letters and no literal aria-label/placeholder/title/alt with letters', () => {
    const offenders: string[] = [];
    for (const file of tsxFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      // JSX text between tags: `>Words<` (expressions in braces are not matched).
      for (const m of text.matchAll(/>\s*([^<>{}\n]*[A-Za-zĂÂÎȘȚăâîșț]{2,}[^<>{}\n]*)\s*</g)) {
        const s = m[1]!.trim();
        if (text[m.index! - 1] === '=' || /[=(;]/.test(s)) continue; // code, not text (arrow return types)
        offenders.push(`${file.replace(SRC, '')}: ${s}`);
      }
      for (const m of text.matchAll(/\b(aria-label|placeholder|title|alt)="([^"]*[A-Za-z][^"]*)"/g)) {
        if (m[2] === 'AIKONIC') continue; // brand name, the same in every language
        offenders.push(`${file.replace(SRC, '')}: ${m[1]}="${m[2]}"`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('logo (port of the template)', () => {
  // The template lives in the sibling project; skipped only where that folder is absent.
  it.skipIf(!existsSync(TEMPLATE))('path strings and viewBox are byte-identical to the template', () => {
    const tpl = readFileSync(TEMPLATE, 'utf8');
    for (const d of Object.values(LOGO_PATHS)) expect(tpl.includes(`"${d}"`), d.slice(0, 20)).toBe(true);
    expect(tpl).toContain(`viewBox="${LOGO_VIEWBOX}"`);
  });

  it('logoFrame follows the template timing', () => {
    expect(logoFrame(0)).toEqual({ rotate: 0, left: 170, right: -167, lettersVisible: false });
    expect(logoFrame(0.6).rotate).toBeCloseTo(540, 6); // half way through the eased spin
    expect(logoFrame(1.2).rotate).toBeCloseTo(1080, 6);
    expect(logoFrame(1.4)).toMatchObject({ left: 170, lettersVisible: false });
    const done = logoFrame(2.1);
    expect(done.left).toBeCloseTo(0, 9);
    expect(done.right).toBeCloseTo(0, 9);
    expect(done.lettersVisible).toBe(true);
    expect(logoFrame(5)).toEqual(logoFrame(2.1));
  });

  it('nav loop: 5 s formed, 2.1 s backwards, 2.1 s forwards (9.2 s)', () => {
    expect(navLoopTime(0)).toBe(2.1);
    expect(navLoopTime(4.99)).toBe(2.1);
    expect(navLoopTime(6)).toBeCloseTo(1.1, 9);
    expect(navLoopTime(7.1)).toBeCloseTo(0, 9);
    expect(navLoopTime(8.1)).toBeCloseTo(1, 9);
    expect(navLoopTime(9.2 + 1)).toBe(2.1);
  });

  it('loader: only /login and /, once per session per route, never with reduced motion', () => {
    const none = () => false;
    expect(shouldShowLoader('/', false, none)).toBe(true);
    expect(shouldShowLoader('/login', false, none)).toBe(true);
    expect(shouldShowLoader('/lobby', false, none)).toBe(false);
    expect(shouldShowLoader('/admin', false, none)).toBe(false);
    expect(shouldShowLoader('/', true, none)).toBe(false);
    expect(shouldShowLoader('/', false, (k) => k === `${LOADER_SEEN_PREFIX}/`)).toBe(false);
    expect(shouldShowLoader('/login', false, (k) => k === `${LOADER_SEEN_PREFIX}/`)).toBe(true);
  });
});

describe('home wall (template data)', () => {
  it('40 tiles over the 7 remaining titles, title (i + floor(i/8)*2) % 7, glow at 20 + i*37 % 65, lazy after 16', () => {
    const tiles = wallLayout();
    expect(tiles).toHaveLength(40);
    expect(WALL_ITEMS).toHaveLength(7);
    expect(tiles[0]).toMatchObject({ titleKey: 'wall.3', x: '20%', eager: true, src: '/posters/wall-4.avif' });
    expect(tiles[8]).toMatchObject({ titleKey: 'wall.6' }); // (8 + 2) % 7 = 3
    expect(tiles[9]).toMatchObject({ titleKey: 'wall.7', x: `${20 + ((9 * 37) % 65)}%` });
    expect(tiles.filter((t) => t.eager)).toHaveLength(16);
    expect(new Set(tiles.map((t) => t.src)).size).toBe(7);
  });

  it('every poster file exists; the three deleted titles have no file left', () => {
    const pub = fileURLToPath(new URL('../public', import.meta.url));
    for (const src of wallLayout().map((t) => t.src)) expect(statSync(join(pub, src)).size, src).toBeGreaterThan(1000);
    for (const gone of ['wall-1', 'wall-2', 'wall-3', 'featured-1', 'featured-2', 'featured-3']) {
      expect(() => statSync(join(pub, 'posters', `${gone}.avif`)), gone).toThrow();
    }
  });
});
