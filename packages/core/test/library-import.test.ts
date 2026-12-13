import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAd, getIntro, listLibrary } from '../src/media/library';
import { importLibraryItem, ImportError, sha256File, topLevelBoxes } from '../src/media/libraryImport';
import { tempDir } from './helpers';

/** PLAN-WATCH W2: import of a library item, with 2 s lavfi clips (no Chrome: --no-poster). */
const tmp = tempDir('serial-libimport-');
const good = join(tmp.dir, 'good.mp4');
const slow = join(tmp.dir, 'moov-last.mp4');
const yuv444 = join(tmp.dir, 'yuv444.mp4');
const dataDir = join(tmp.dir, 'data');
const TEXTS = { title: 'Test', meta: 'Trailer · 2 s', episode: 'Episode 1', synopsis: 'A test clip.' };

function clip(out: string, extra: string[], pix = 'yuv420p') {
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', pix, '-c:a', 'aac', '-shortest', ...extra, out,
  ]);
}

function descriptor(name: string, source: string, slug = 'test-clip'): string {
  const p = join(tmp.dir, `${name}.json`);
  writeFileSync(p, JSON.stringify({ slug, kind: 'trailer', source, posterSource: join(tmp.dir, 'missing-base.mp4'), posterTimeSec: 1, fallbackPosterTimeSec: 1, posterTitle: ['Test'], texts: { en: TEXTS, ro: TEXTS } }));
  return p;
}

beforeAll(() => {
  clip(good, ['-movflags', '+faststart']);
  clip(slow, []);
  clip(yuv444, ['-movflags', '+faststart'], 'yuv444p');
});
afterAll(() => tmp.cleanup());

describe('library import', () => {
  it('moov detection', () => {
    const g = topLevelBoxes(good);
    expect(g.indexOf('moov')).toBeLessThan(g.indexOf('mdat'));
    const s = topLevelBoxes(slow);
    expect(s.indexOf('moov')).toBeGreaterThan(s.indexOf('mdat'));
  });

  it('imports: files present, hash equal, source untouched; second run is a no-op', async () => {
    const before = { sha: await sha256File(good), mtime: statSync(good).mtimeMs, size: statSync(good).size };
    const logs: string[] = [];
    const r = await importLibraryItem({ descriptorPath: descriptor('good', good), repoRoot: tmp.dir, dataDir, noPoster: true, log: (m) => logs.push(m) });
    expect(r.status).toBe('imported');
    const dir = join(dataDir, 'library', 'test-clip');
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(dir, 'backdrop.avif'))).toBe(true);
    expect(existsSync(join(dir, 'poster.avif'))).toBe(false);
    expect(existsSync(join(dir, 'video.mp4.tmp'))).toBe(false);
    expect(await sha256File(join(dir, 'video.mp4'))).toBe(before.sha);
    expect(r.warnings.some((w) => w.includes('missing'))).toBe(true); // fallback frame from the film itself
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    expect(m).toMatchObject({ slug: 'test-clip', kind: 'trailer', width: 320, height: 180, size: before.size, sha256: before.sha });
    expect(m.durationMs).toBeGreaterThan(1900);
    // Source unchanged.
    expect(await sha256File(good)).toBe(before.sha);
    expect(statSync(good).mtimeMs).toBe(before.mtime);
    // Listed by the server scan, without a poster.
    expect(listLibrary(dataDir).map((i) => [i.slug, i.hasPoster, i.hasBackdrop])).toEqual([['test-clip', false, true]]);
    // Second run: nothing written.
    const mtimes = ['video.mp4', 'manifest.json', 'backdrop.avif'].map((f) => statSync(join(dir, f)).mtimeMs);
    const again = await importLibraryItem({ descriptorPath: descriptor('good', good), repoRoot: tmp.dir, dataDir, noPoster: true });
    expect(again.status).toBe('unchanged');
    expect(['video.mp4', 'manifest.json', 'backdrop.avif'].map((f) => statSync(join(dir, f)).mtimeMs)).toEqual(mtimes);
  });

  it('refuses a moov-last file and a non-yuv420p file, writing nothing', async () => {
    await expect(importLibraryItem({ descriptorPath: descriptor('slow', slow, 'slow'), repoRoot: tmp.dir, dataDir, noPoster: true })).rejects.toThrow(/moov/);
    await expect(importLibraryItem({ descriptorPath: descriptor('444', yuv444, 'four'), repoRoot: tmp.dir, dataDir, noPoster: true })).rejects.toThrow(ImportError);
    await expect(importLibraryItem({ descriptorPath: descriptor('444', yuv444, 'four'), repoRoot: tmp.dir, dataDir, noPoster: true })).rejects.toThrow(/yuv420p/);
    expect(existsSync(join(dataDir, 'library', 'slow'))).toBe(false);
    expect(existsSync(join(dataDir, 'library', 'four'))).toBe(false);
  });

  it('refuses a bad descriptor slug and a missing source', async () => {
    const p = join(tmp.dir, 'bad.json');
    writeFileSync(p, JSON.stringify({ slug: '../x', kind: 'trailer', source: good, posterTimeSec: 1, fallbackPosterTimeSec: 1, posterTitle: ['x'], texts: { en: TEXTS, ro: TEXTS } }));
    await expect(importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir, noPoster: true })).rejects.toThrow();
    await expect(importLibraryItem({ descriptorPath: descriptor('none', join(tmp.dir, 'nope.mp4'), 'none'), repoRoot: tmp.dir, dataDir, noPoster: true })).rejects.toThrow(/not found/);
  });

  it('intro: byte copy + manifest only (no poster, backdrop or Chrome), hidden from the list, rerun is a no-op', async () => {
    const p = join(tmp.dir, 'intro.json');
    writeFileSync(p, JSON.stringify({ slug: '_intro', kind: 'intro', source: good, texts: { en: TEXTS, ro: TEXTS } }));
    const before = { sha: await sha256File(good), mtime: statSync(good).mtimeMs };
    const introData = join(tmp.dir, 'intro-data');
    // chromeBin points nowhere: the intro must not need it.
    const r = await importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir: introData, chromeBin: '/nonexistent/chrome' });
    expect(r.status).toBe('imported');
    expect(r.warnings).toEqual([]);
    const dir = join(introData, 'library', '_intro');
    expect(await sha256File(join(dir, 'video.mp4'))).toBe(before.sha);
    expect(existsSync(join(dir, 'poster.avif'))).toBe(false);
    expect(existsSync(join(dir, 'backdrop.avif'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))).toMatchObject({ slug: '_intro', kind: 'intro', sha256: before.sha });
    expect(listLibrary(introData)).toEqual([]);
    expect(getIntro(introData)).toMatchObject({ path: join(dir, 'video.mp4') });
    expect(await sha256File(good)).toBe(before.sha);
    expect(statSync(good).mtimeMs).toBe(before.mtime);
    const mtimes = ['video.mp4', 'manifest.json'].map((f) => statSync(join(dir, f)).mtimeMs);
    expect((await importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir: introData })).status).toBe('unchanged');
    expect(['video.mp4', 'manifest.json'].map((f) => statSync(join(dir, f)).mtimeMs)).toEqual(mtimes);
  });

  it('ad (YOUR AD HERE loop, 2026-12-12 night item 12): hidden like the intro, both orientations, wrong kind refused', async () => {
    const before = await sha256File(good);
    const adData = join(tmp.dir, 'ad-data');
    for (const slug of ['_ad', '_ad_v']) {
      const p = join(tmp.dir, `${slug}.json`);
      writeFileSync(p, JSON.stringify({ slug, kind: 'ad', source: good, texts: { en: TEXTS, ro: TEXTS } }));
      const r = await importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir: adData, chromeBin: '/nonexistent/chrome' });
      expect(r.status).toBe('imported');
      const dir = join(adData, 'library', slug);
      expect(await sha256File(join(dir, 'video.mp4'))).toBe(before);
      expect(existsSync(join(dir, 'poster.avif'))).toBe(false);
      expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))).toMatchObject({ slug, kind: 'ad' });
      expect((await importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir: adData })).status).toBe('unchanged');
    }
    expect(listLibrary(adData)).toEqual([]);
    expect(getAd(adData, 'landscape')).toMatchObject({ path: join(adData, 'library', '_ad', 'video.mp4') });
    expect(getAd(adData, 'portrait')).toMatchObject({ path: join(adData, 'library', '_ad_v', 'video.mp4') });
    expect(getIntro(adData)).toBeNull();
    // `_ad` cannot hold an intro, `_intro` cannot hold an ad, and an ad slug is not a film slug.
    for (const [slug, kind] of [['_ad', 'intro'], ['_intro', 'ad'], ['my-ad', 'ad']]) {
      const q = join(tmp.dir, `bad-${slug}-${kind}.json`);
      writeFileSync(q, JSON.stringify({ slug, kind, source: good, texts: { en: TEXTS, ro: TEXTS } }));
      await expect(importLibraryItem({ descriptorPath: q, repoRoot: tmp.dir, dataDir: join(tmp.dir, 'bad-ad') })).rejects.toThrow();
    }
    expect(existsSync(join(tmp.dir, 'bad-ad'))).toBe(false);
  });

  it('intro: a moov-last source is refused (never remuxed); `_intro` is not accepted as a film slug', async () => {
    const p = join(tmp.dir, 'intro-slow.json');
    writeFileSync(p, JSON.stringify({ slug: '_intro', kind: 'intro', source: slow, texts: { en: TEXTS, ro: TEXTS } }));
    await expect(importLibraryItem({ descriptorPath: p, repoRoot: tmp.dir, dataDir: join(tmp.dir, 'intro-slow') })).rejects.toThrow(/moov/);
    const q = join(tmp.dir, 'intro-film.json');
    writeFileSync(q, JSON.stringify({ slug: '_intro', kind: 'trailer', source: good, posterTimeSec: 1, fallbackPosterTimeSec: 1, posterTitle: ['x'], texts: { en: TEXTS, ro: TEXTS } }));
    await expect(importLibraryItem({ descriptorPath: q, repoRoot: tmp.dir, dataDir: join(tmp.dir, 'intro-film'), noPoster: true })).rejects.toThrow();
    expect(existsSync(join(tmp.dir, 'intro-film', 'library', '_intro'))).toBe(false);
  });

  it('the shipped intro descriptor parses', async () => {
    const { DescriptorSchema } = await import('../src/media/libraryImport');
    const d = DescriptorSchema.parse(JSON.parse(readFileSync(join(import.meta.dirname, '../../../scripts/library/_intro.json'), 'utf8')));
    expect(d).toMatchObject({ slug: '_intro', kind: 'intro', source: '~/Downloads/Aikonic_intro_720p.mp4' });
  });
});

describe('descriptor: Let Us Out (second trailer) and the optional poster framing', () => {
  it('the real descriptor parses, keeps its 2:3 framing and the honest EN/RO meta; posterCrop stays optional', async () => {
    const { DescriptorSchema } = await import('../src/media/libraryImport');
    const root = join(__dirname, '../../..');
    const d = DescriptorSchema.parse(JSON.parse(readFileSync(join(root, 'scripts/library/let-us-out.json'), 'utf8')));
    expect(d).toMatchObject({ slug: 'let-us-out', kind: 'trailer', posterCrop: { zoom: 2, x: 0.48, y: 1 } });
    if (d.kind === 'intro') throw new Error('unexpected');
    expect(d.texts.en.meta).toBe('Trailer · Horror · 1 min · HD · In English, English subtitles in the picture');
    const r = DescriptorSchema.parse(JSON.parse(readFileSync(join(root, 'scripts/library/raionul-de-noapte.json'), 'utf8')));
    expect('posterCrop' in r ? r.posterCrop : undefined).toBeUndefined();
    expect(() => DescriptorSchema.parse({ ...d, posterCrop: { zoom: 0.5, x: 0, y: 0 } })).toThrow();
  });
});
