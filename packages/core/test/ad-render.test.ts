import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeSource } from '../src/media/libraryImport';

/**
 * DECISIONS 2026-12-12 night, item 12: the rendered "YOUR AD HERE" loops (scripts/render-ad.ts) are exactly 20 s,
 * 30 fps, H.264 yuv420p + AAC, moov first (importable), and seamless: the jump from the last frame to the first is no
 * bigger than an ordinary frame step.
 */
const ROOT = join(__dirname, '..', '..', '..');
const FILES = [
  { file: 'docs/assets/ad/your-ad-here-1280x720.mp4', w: 1280, h: 720 },
  { file: 'docs/assets/ad/your-ad-here-720x1280.mp4', w: 720, h: 1280 },
];

/** PSNR between frame a and frame b (30 fps), decoding only from the nearest keyframe (cheap: no full decode). */
function psnrStep(path: string, a: number, b: number): number {
  const at = (n: number) => ['-ss', Math.max(0, n / 30 - 0.005).toFixed(3), '-i', path];
  const r = spawnSync('ffmpeg', ['-nostdin', ...at(a), ...at(b), '-filter_complex', '[0:v]trim=end_frame=1[x];[1:v]trim=end_frame=1[y];[x][y]psnr', '-an', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /average:([0-9.]+|inf)/.exec(r.stderr);
  if (!m) throw new Error(`no psnr: ${r.stderr.slice(-300)}`);
  return m[1] === 'inf' ? 99 : Number(m[1]);
}

describe('rendered ad loops', () => {
  for (const f of FILES) {
    const path = join(ROOT, f.file);
    it.skipIf(!existsSync(path))(`${f.w}x${f.h}: 20.000 s, 600 frames, importable, seamless`, async () => {
      const p = await probeSource(path); // throws unless h264 yuv420p + aac + moov before mdat
      expect(p).toMatchObject({ width: f.w, height: f.h, durationMs: 20_000 });
      // Packets, not decoded frames (no full decode): one packet per frame in this H.264 stream.
      const frames = execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets,r_frame_rate', '-of', 'csv=p=0', path], { encoding: 'utf8' }).trim();
      expect(frames).toBe('30/1,600');
      const wrap = psnrStep(path, 599, 0);
      const ordinary = Math.min(psnrStep(path, 0, 1), psnrStep(path, 598, 599));
      expect(wrap).toBeGreaterThan(ordinary - 6);
    }, 60_000);
  }
});
