import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `tsx scripts/render-ad.ts [--src <html>] [--out-dir <dir>]` (DECISIONS 2026-12-12 night, item 12): renders the
 * owner's "YOUR AD HERE" piece (a 20 s DOM/canvas loop driven by its global `frame(t)`) to H.264/AAC MP4s for the
 * watch page's waiting filler, in two orientations: 1280x720 and 720x1280 (the piece sizes itself from the viewport,
 * so a 9:16 film gets a real vertical layout instead of a letterboxed 16:9 one).
 *
 * How: headless Chrome driven over CDP with Node's built-in WebSocket (no dependency). Before the page loads,
 * `requestAnimationFrame` is replaced by a no-op, so the piece's own clock never runs; then each frame is set with
 * `frame(i / FPS)` and captured as PNG. The source file is only read (its sha256 is checked before and after).
 *
 * Seamless loop: the text is invisible at t=0 and t=20, but the background (`a = t * .5`, non-commensurate sines) is
 * NOT periodic, so a plain 0..20 s render jumps at the wrap. The last second is cross-faded (ffmpeg xfade, linear)
 * into the second BEFORE t=0 (frames at t = -1..0, where the piece shows only its background), so the last frame
 * flows into the first. Output: exactly 20.000 s, 30 fps (600 frames), yuv420p BT.709, a silent AAC track,
 * `+faststart` (moov first: the import script refuses anything else).
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FPS = 30;
const DURATION = 20;
const SEAM = 1; // seconds cross-faded at the loop point
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
};
const SRC = resolve(arg('--src', join(homedir(), 'Downloads/your_ad_here-2.html')));
const OUT_DIR = resolve(arg('--out-dir', join(ROOT, 'docs/assets/ad')));
const VARIANTS = [
  { name: 'landscape', w: 1280, h: 720, file: 'your-ad-here-1280x720.mp4' },
  { name: 'portrait', w: 720, h: 1280, file: 'your-ad-here-720x1280.mp4' },
].filter((v) => arg('--only', '') === '' || arg('--only', '') === v.name);

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((res, rej) =>
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => (err ? rej(new Error(`${bin}: ${stderr || err.message}`)) : res(String(stdout)))),
  );
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  private listeners: ((m: { method: string; params: unknown }) => void)[] = [];
  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: unknown };
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.rej(new Error(m.error.message));
        else p?.res(m.result);
      } else if (m.method) for (const l of this.listeners) l({ method: m.method, params: m.params });
    });
  }
  static open(url: string): Promise<Cdp> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => res(new Cdp(ws)), { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP connection failed')), { once: true });
    });
  }
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res: res as (v: unknown) => void, rej }));
  }
  once(method: string): Promise<unknown> {
    return new Promise((res) => {
      const l = (m: { method: string; params: unknown }) => {
        if (m.method !== method) return;
        this.listeners = this.listeners.filter((x) => x !== l);
        res(m.params);
      };
      this.listeners.push(l);
    });
  }
  async eval(expression: string): Promise<unknown> {
    const r = await this.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }
  close() {
    this.ws.close();
  }
}

async function renderVariant(v: (typeof VARIANTS)[number], work: string): Promise<string> {
  const profile = join(work, `chrome-${v.name}`);
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      `--window-size=${v.w},${v.h}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  try {
    let port = '';
    for (let i = 0; i < 200 && !port; i++) {
      await sleep(100);
      const f = join(profile, 'DevToolsActivePort');
      if (existsSync(f)) port = readFileSync(f, 'utf8').split('\n')[0]!.trim();
    }
    if (!port) throw new Error('Chrome did not open its debugging port');
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('no page target');
    const cdp = await Cdp.open(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: v.w, height: v.h, deviceScaleFactor: 1, mobile: false });
    // The piece's own clock never runs: frames are set by hand.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = () => 0;' });
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: pathToFileURL(SRC).href });
    await loaded;
    const fontOk = await cdp.eval(`document.fonts.ready.then(() => { meas(); return document.fonts.check('900 40px "Arial Black"') && innerWidth === ${v.w} && innerHeight === ${v.h}; })`);
    if (fontOk !== true) throw new Error(`page not ready (Arial Black loaded and viewport ${v.w}x${v.h}): ${String(fontOk)}`);

    const shoot = async (t: number, path: string) => {
      await cdp.eval(`frame(${t}); new Promise((r) => { const to = setTimeout(r, 250); __raf(() => __raf(() => { clearTimeout(to); r(); })); })`);
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', fromSurface: true });
      writeFileSync(path, Buffer.from(shot.data, 'base64'));
    };
    const dirA = join(work, `${v.name}-a`);
    const dirB = join(work, `${v.name}-b`);
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const n = FPS * DURATION;
    for (let i = 0; i < n; i++) {
      await shoot(i / FPS, join(dirA, `${String(i).padStart(4, '0')}.png`));
      if (i % 100 === 0) console.log(`${v.name}: frame ${i}/${n}`);
    }
    // The second before t=0 (background only): the cross-fade target of the last second.
    for (let i = 0; i < FPS * SEAM; i++) await shoot(-SEAM + i / FPS, join(dirB, `${String(i).padStart(4, '0')}.png`));
    cdp.close();

    const out = join(OUT_DIR, v.file);
    const tmp = `${out}.tmp.mp4`;
    await run('ffmpeg', [
      '-nostdin', '-y', '-v', 'error',
      '-framerate', String(FPS), '-i', join(dirA, '%04d.png'),
      '-framerate', String(FPS), '-i', join(dirB, '%04d.png'),
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-filter_complex', `[0:v][1:v]xfade=transition=fade:duration=${SEAM}:offset=${DURATION - SEAM},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`,
      '-map', '[v]', '-map', '2:a',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-profile:v', 'high', '-r', String(FPS), '-g', String(FPS * 2),
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-c:a', 'aac', '-b:a', '64k',
      '-t', String(DURATION),
      '-movflags', '+faststart',
      tmp,
    ]);
    renameSync(tmp, out);
    return out;
  } finally {
    chrome.kill('SIGTERM');
  }
}

async function main() {
  if (!existsSync(SRC)) throw new Error(`source not found: ${SRC}`);
  const before = sha(SRC);
  mkdirSync(OUT_DIR, { recursive: true });
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'aikonic-ad-'));
  try {
    for (const v of VARIANTS) {
      const out = await renderVariant(v, work);
      const probe = await run('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,pix_fmt,width,height,nb_read_frames,r_frame_rate,duration:format=duration', '-of', 'json', out]);
      console.log(`${out}\n${probe}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (sha(SRC) !== before) throw new Error('the source changed while rendering (it must never be modified)');
  console.log(`source unchanged: sha256 ${before}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
