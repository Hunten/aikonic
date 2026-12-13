import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AD_SLUGS, INTRO_SLUG, libraryRoot, ManifestSchema, SLUG_RE, type LibraryManifest } from './library';

/**
 * `pnpm library:import [descriptor]` (PLAN-WATCH W2). Copies a finished film into `data/library/<slug>/` as served
 * files. The source is only ever opened for reading: it is probed, hashed and copied byte for byte (never remuxed or
 * re-encoded); an unsuitable file is refused. Poster art comes from a frame of a clean cut (`posterSource`): a 16:9
 * backdrop (AVIF, no title) and a 2:3 poster with the title drawn by headless Chrome from the app's own fonts (the
 * Mac's ffmpeg has no drawtext). The manifest is written last, atomically; a rerun with the same source is a no-op.
 * Never touches the database.
 */

const Texts = z.object({ title: z.string().min(1), meta: z.string(), episode: z.string(), synopsis: z.string() });
const FilmDescriptor = z.object({
  slug: z.string().regex(SLUG_RE),
  kind: z.enum(['trailer', 'film']),
  /** Paths relative to the repository root (or absolute, or starting with `~/`). */
  source: z.string().min(1),
  posterSource: z.string().min(1).optional(),
  posterTimeSec: z.number().min(0),
  /** Frame of `source` used when `posterSource` is missing (a burned-in subtitle may show: check the image). */
  fallbackPosterTimeSec: z.number().min(0),
  /** Title lines drawn on the poster (upper-cased by CSS). */
  posterTitle: z.array(z.string().min(1)).min(1).max(4),
  /**
   * Optional 2:3 framing of the poster frame: zoom >= 1 over the 720 px-high frame, then a 480x720 window placed at
   * x/y (0 = left/top, 1 = right/bottom of the free space). Absent = the centre crop at zoom 1 (as before).
   */
  posterCrop: z.object({ zoom: z.number().min(1).max(4), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional(),
  texts: z.object({ en: Texts, ro: Texts }),
});
/** The intro (`_intro`): probe, hash-verified byte copy and manifest only; no poster, backdrop, Chrome or avifenc. */
const IntroDescriptor = z.object({
  slug: z.literal(INTRO_SLUG),
  kind: z.literal('intro'),
  source: z.string().min(1),
  texts: z.object({ en: Texts, ro: Texts }),
});
/** The "YOUR AD HERE" waiting loop (`_ad` / `_ad_v`): imported exactly like the intro (hidden, no poster). */
const AdDescriptor = z.object({
  slug: z.enum([AD_SLUGS.landscape, AD_SLUGS.portrait]),
  kind: z.literal('ad'),
  source: z.string().min(1),
  texts: z.object({ en: Texts, ro: Texts }),
});
export const DescriptorSchema = z.discriminatedUnion('kind', [FilmDescriptor.extend({ kind: z.literal('trailer') }), FilmDescriptor.extend({ kind: z.literal('film') }), IntroDescriptor, AdDescriptor]);
export type Descriptor = z.infer<typeof DescriptorSchema>;

/** `~/x` -> home folder; otherwise relative to the repository root. */
function resolveSource(repoRoot: string, p: string): string {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : resolve(repoRoot, p);
}

export type ImportOpts = {
  descriptorPath: string;
  repoRoot: string;
  dataDir: string;
  noPoster?: boolean;
  chromeBin?: string;
  fontsDir?: string;
  log?: (msg: string) => void;
};
export type ImportResult = { status: 'imported' | 'unchanged'; dir: string; manifest: LibraryManifest; warnings: string[] };

export class ImportError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ImportError';
  }
}

export const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function run(bin: string, args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) rej(new ImportError(`${bin.split('/').pop()} failed: ${(stderr || err.message).toString().slice(-400)}`));
      else res({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Top-level MP4 box types in file order (reads headers only, read-only). */
export function topLevelBoxes(path: string): string[] {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    const out: string[] = [];
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= size && out.length < 64) {
      readSync(fd, head, 0, 16, pos);
      let len = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (len < 8) break;
      out.push(type);
      pos += len;
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

type Probe = { durationMs: number; width: number; height: number };

/** H.264 yuv420p video + AAC audio, `moov` before `mdat` (progressive playback); otherwise refuse. */
export async function probeSource(path: string): Promise<Probe> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]);
  const p = JSON.parse(stdout) as { streams: { codec_type: string; codec_name?: string; pix_fmt?: string; width?: number; height?: number }[]; format?: { duration?: string } };
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  const problems: string[] = [];
  if (!v || v.codec_name !== 'h264') problems.push(`video codec ${v?.codec_name ?? 'none'} (need h264)`);
  if (v && v.pix_fmt !== 'yuv420p') problems.push(`pixel format ${v.pix_fmt} (need yuv420p)`);
  if (!a || a.codec_name !== 'aac') problems.push(`audio codec ${a?.codec_name ?? 'none'} (need aac)`);
  const boxes = topLevelBoxes(path);
  const moov = boxes.indexOf('moov');
  const mdat = boxes.indexOf('mdat');
  if (moov < 0 || mdat < 0 || moov > mdat) problems.push('moov atom is not before mdat (not fast-start; this script never remuxes)');
  const durationMs = Math.round(Number(p.format?.duration ?? 0) * 1000);
  if (!(durationMs > 0)) problems.push('no duration');
  if (problems.length > 0) throw new ImportError(`refused ${path}: ${problems.join('; ')}`);
  return { durationMs, width: v!.width!, height: v!.height! };
}

function writeAtomic(path: string, data: string | Buffer): void {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

function posterHtml(frameDataUri: string, fonts: { latin: string; ext: string }, lines: string[]): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:A;src:url(${fonts.latin}) format('woff2');unicode-range:U+0000-00FF,U+2000-206F}
@font-face{font-family:A;src:url(${fonts.ext}) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+1E00-1EFF}
html,body{margin:0;width:480px;height:720px;overflow:hidden;background:#080304}
.f{position:absolute;inset:0;background:url(${frameDataUri}) center/cover no-repeat}
.s{position:absolute;left:0;right:0;bottom:0;height:46%;background:linear-gradient(0deg,#080304 0,#080304e6 38%,#08030400 100%)}
h1{position:absolute;left:28px;right:28px;bottom:34px;margin:0;font:400 76px/0.96 A,Impact,sans-serif;text-transform:uppercase;color:#fff;letter-spacing:.01em;text-shadow:0 2px 18px #000}
h1 i{display:block;width:56px;height:5px;background:#e50f2a;margin-bottom:16px}
</style></head><body><div class="f"></div><div class="s"></div><h1><i></i>${lines.map(esc).join('<br>')}</h1></body></html>`;
}

/** Imports one descriptor. Throws ImportError on any refused input. */
export async function importLibraryItem(o: ImportOpts): Promise<ImportResult> {
  const log = o.log ?? (() => {});
  const warnings: string[] = [];
  const warn = (m: string) => {
    warnings.push(m);
    log(`warning: ${m}`);
  };
  const d = DescriptorSchema.parse(JSON.parse(readFileSync(o.descriptorPath, 'utf8')));
  const source = resolveSource(o.repoRoot, d.source);
  /** Hidden items (intro, ad): byte copy + manifest only. */
  const intro = d.kind === 'intro' || d.kind === 'ad';
  if (!existsSync(source)) throw new ImportError(`source not found: ${source}`);
  const srcStat = statSync(source);
  if (!srcStat.isFile()) throw new ImportError(`source is not a file: ${source}`);
  const probe = await probeSource(source);
  const sha = await sha256File(source);
  log(`source ok: ${probe.width}x${probe.height}, ${probe.durationMs} ms, ${srcStat.size} bytes, sha256 ${sha}`);

  const dir = join(libraryRoot(o.dataDir), d.slug);
  const video = join(dir, 'video.mp4');
  const manifestPath = join(dir, 'manifest.json');
  const posterPath = join(dir, 'poster.avif');
  const backdropPath = join(dir, 'backdrop.avif');

  // Rerun with the same source and texts: nothing to do.
  if (existsSync(manifestPath) && existsSync(video) && (intro || (existsSync(backdropPath) && (o.noPoster || existsSync(posterPath))))) {
    const old = ManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (
      old.success &&
      old.data.sha256 === sha &&
      old.data.size === srcStat.size &&
      statSync(video).size === srcStat.size &&
      JSON.stringify(old.data.texts) === JSON.stringify(d.texts) &&
      old.data.kind === d.kind &&
      (await sha256File(video)) === sha
    ) {
      log(`unchanged: ${dir}`);
      return { status: 'unchanged', dir, manifest: old.data, warnings };
    }
  }

  mkdirSync(dir, { recursive: true });
  // Video: byte copy to *.tmp, verify size + hash against the source, then rename.
  if (!(existsSync(video) && statSync(video).size === srcStat.size && (await sha256File(video)) === sha)) {
    const tmp = `${video}.tmp`;
    copyFileSync(source, tmp);
    const copied = statSync(tmp).size;
    const copiedSha = await sha256File(tmp);
    if (copied !== srcStat.size || copiedSha !== sha) {
      rmSync(tmp, { force: true });
      throw new ImportError(`copy verification failed (size ${copied} vs ${srcStat.size}, sha ${copiedSha} vs ${sha})`);
    }
    renameSync(tmp, video);
    log(`copied video.mp4 (${copied} bytes, sha256 verified)`);
  }

  // Poster art from one frame of the clean cut (or the film itself as a fallback). The intro has none.
  const work = intro ? null : mkdtempSync(join(tmpdir(), 'aikonic-import-'));
  if (work && d.kind !== 'intro' && d.kind !== 'ad') try {
    let frameSrc = d.posterSource ? resolveSource(o.repoRoot, d.posterSource) : null;
    let at = d.posterTimeSec;
    if (!frameSrc || !existsSync(frameSrc)) {
      warn(`poster source ${d.posterSource ?? '(none)'} missing: using the film at ${d.fallbackPosterTimeSec} s (a burned-in subtitle may show; check the image)`);
      frameSrc = source;
      at = d.fallbackPosterTimeSec;
    }
    const frame = join(work, 'frame.png');
    await run('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-ss', String(at), '-i', frameSrc, '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', frame]);
    await run('avifenc', ['-q', '50', '-s', '6', frame, `${backdropPath}.tmp.avif`]);
    renameSync(`${backdropPath}.tmp.avif`, backdropPath);
    log(`backdrop.avif ${statSync(backdropPath).size} bytes`);

    if (o.noPoster) {
      warn('--no-poster: poster skipped (the card uses the gradient tile)');
    } else {
      const chrome = o.chromeBin ?? DEFAULT_CHROME;
      if (!existsSync(chrome)) {
        warn(`Chrome not found at ${chrome}: poster skipped (set CHROME_BIN)`);
      } else {
        const fontsDir = o.fontsDir ?? join(o.repoRoot, 'apps/web/public/fonts');
        const uri = (p: string, type: string) => `data:${type};base64,${readFileSync(p).toString('base64')}`;
        // A 480x720 centre crop of the frame, as a data URI (no file:// cross-origin rules to fight).
        const crop = join(work, 'crop.png');
        const pc = d.posterCrop;
        const vf = pc ? `scale=-2:${Math.round(720 * pc.zoom / 2) * 2},crop=480:720:(iw-480)*${pc.x}:(ih-720)*${pc.y}` : 'scale=-2:720,crop=480:720';
        await run('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-i', frame, '-vf', vf, crop]);
        const html = join(work, 'poster.html');
        writeFileSync(
          html,
          posterHtml(uri(crop, 'image/png'), { latin: uri(join(fontsDir, 'anton-latin.woff2'), 'font/woff2'), ext: uri(join(fontsDir, 'anton-latin-ext.woff2'), 'font/woff2') }, d.posterTitle),
        );
        const shot = join(work, 'poster.png');
        await run(chrome, [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          '--no-first-run',
          '--no-default-browser-check',
          '--force-device-scale-factor=1',
          `--user-data-dir=${join(work, 'chrome')}`,
          '--window-size=480,720',
          '--virtual-time-budget=3000',
          `--screenshot=${shot}`,
          pathToFileURL(html).href,
        ]);
        if (!existsSync(shot)) throw new ImportError('Chrome wrote no screenshot');
        await run('avifenc', ['-q', '60', '-s', '6', shot, `${posterPath}.tmp.avif`]);
        renameSync(`${posterPath}.tmp.avif`, posterPath);
        log(`poster.avif ${statSync(posterPath).size} bytes`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const manifest: LibraryManifest = {
    version: 1,
    slug: d.slug,
    kind: d.kind,
    durationMs: probe.durationMs,
    width: probe.width,
    height: probe.height,
    size: srcStat.size,
    sha256: sha,
    importedAt: new Date().toISOString(),
    texts: d.texts,
  };
  writeAtomic(manifestPath, `${JSON.stringify(ManifestSchema.parse(manifest), null, 2)}\n`);
  log(`manifest.json written: ${dir}`);
  return { status: 'imported', dir, manifest, warnings };
}
