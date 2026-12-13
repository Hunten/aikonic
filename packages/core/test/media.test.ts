import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnRunner } from '../src/health/checks';
import { checkCapabilities, missingCapabilities } from '../src/media/capabilities';
import { playThresholdMs, renderPlaylist, segmentName, syncPlaylist } from '../src/media/hls';
import { bedVolume, buildMixArgs, checkSegment } from '../src/media/mix';
import { profileFor, TEST_PROFILE } from '../src/media/profile';
import { planTiming, splitLine } from '../src/media/timing';
import { tempDir } from './helpers';

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;

describe('A4 timing', () => {
  it('planTiming thresholds (need = speech + 300 + 400 ms)', () => {
    expect(planTiming(3300)).toBe(4);
    expect(planTiming(3301)).toBe(6);
    expect(planTiming(5300)).toBe(6);
    expect(planTiming(5301)).toBe(8);
    expect(planTiming(7300)).toBe(8);
    expect(planTiming(7301)).toBe('split');
  });

  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  it('splits at the sentence boundary nearest the middle (RO and EN); words are kept', () => {
    const ro = 'Știu unde merge tramvaiul ăsta. Am așteptat patruzeci de ani să-l prind din nou.';
    expect(splitLine(ro)).toEqual(['Știu unde merge tramvaiul ăsta.', 'Am așteptat patruzeci de ani să-l prind din nou.']);
    const en = 'Stop. I know where this tram goes and why. We waited forty years for it. Get on.';
    const p = splitLine(en)!;
    expect(p).toEqual(['Stop. I know where this tram goes and why.', 'We waited forty years for it. Get on.']);
    expect(words(p.join(' '))).toEqual(words(en));
  });

  it('falls back to a clause boundary, never inside a clause; one clause -> null', () => {
    const c = 'Am așteptat patruzeci de ani, iar acum tramvaiul a venit în sfârșit';
    expect(splitLine(c)).toEqual(['Am așteptat patruzeci de ani,', 'iar acum tramvaiul a venit în sfârșit']);
    expect(splitLine('We waited forty long years for this very tram to come back to us')).toBeNull();
    expect(splitLine('Hello.')).toBeNull();
  });
});

describe('A3 profile', () => {
  it('16:9 and 9:16 at 24 fps, GOP 48', () => {
    expect(profileFor('16:9')).toEqual({ width: 1280, height: 720, fps: 24, gop: 48 });
    expect(profileFor('9:16')).toEqual({ width: 720, height: 1280, fps: 24, gop: 48 });
  });
});

describe('A5 mix arguments', () => {
  it('voice + ducked bed: snapshot of the argument array (no shell, tmp output, mpegts)', () => {
    const args = buildMixArgs({ video: '/v.mp4', voice: '/voice.wav', music: { intensity: 0.3 }, finalSec: 5, profile: profileFor('16:9'), out: '/final.ts' });
    expect(args).toMatchInlineSnapshot(`
      [
        "-i",
        "/v.mp4",
        "-i",
        "/voice.wav",
        "-f",
        "lavfi",
        "-t",
        "5",
        "-i",
        "sine=f=110:r=48000",
        "-filter_complex",
        "[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,tpad=stop_mode=clone:stop_duration=5,format=yuv420p[v];[1:a]adelay=300:all=1,apad=whole_dur=5,asplit=2[vo][sc];[2:a]volume=0.15[m];[m][sc]sidechaincompress=threshold=0.03:ratio=10:attack=20:release=400[duck];[duck][vo]amix=inputs=2:normalize=0:duration=longest,aformat=sample_rates=48000:channel_layouts=stereo[a]",
        "-map",
        "[v]",
        "-map",
        "[a]",
        "-frames:v",
        "120",
        "-t",
        "5",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-profile:v",
        "high",
        "-level",
        "4.0",
        "-g",
        "48",
        "-keyint_min",
        "48",
        "-sc_threshold",
        "0",
        "-force_key_frames",
        "expr:eq(n,0)",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-f",
        "mpegts",
        "/final.ts.tmp",
      ]
    `);
  });

  it('no voice -> anullsrc, no bed -> no sidechain; bed volume bounds', () => {
    const args = buildMixArgs({ video: '/v.mp4', finalSec: 10, profile: TEST_PROFILE, out: '/f.ts' });
    expect(args).toContain('anullsrc=r=48000:cl=mono');
    expect(args.join(' ')).not.toContain('sidechaincompress');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('240');
    expect(bedVolume(1)).toBe(0.5);
    expect(bedVolume(0)).toBe(0.15);
  });

  it('checkSegment flags an off-profile file', () => {
    const good = {
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuv420p', r_frame_rate: '24/1', nb_read_packets: '120' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
      ],
      packets: [{ stream_index: 0, flags: 'K__' }],
    };
    expect(checkSegment(good, TEST_PROFILE, 5)).toEqual([]);
    const bad = structuredClone(good);
    bad.streams[0]!.r_frame_rate = '30/1';
    bad.streams[0]!.nb_read_packets = '150';
    bad.packets[0]!.flags = '___';
    expect(checkSegment(bad, TEST_PROFILE, 5)).toHaveLength(3);
  });
});

describe('A6 playlist', () => {
  let t: ReturnType<typeof tempDir>;
  afterEach(() => t?.cleanup());

  it('renders the EVENT playlist; ENDLIST only when ended', () => {
    const text = renderPlaylist([{ file: 'seg-00000-abcdef12.ts', durationMs: 5000 }], false);
    expect(text).toBe(
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n' +
        '#EXT-X-START:TIME-OFFSET=0\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-DISCONTINUITY\n#EXTINF:5.000,\nseg-00000-abcdef12.ts\n',
    );
    expect(renderPlaylist([], true)).toMatch(/#EXT-X-ENDLIST\n$/);
    expect(segmentName(3, '0a1b2c3d-4e5f-6789-abcd-ef0123456789')).toBe('seg-00003-0a1b2c3d.ts');
  });

  it('syncPlaylist is append-only, idempotent, atomic, and closes with ENDLIST', () => {
    t = tempDir();
    const src = join(t.dir, 'src');
    mkdirSync(src);
    const ids = ['11111111-0000-4000-8000-000000000000', '22222222-0000-4000-8000-000000000000', '33333333-0000-4000-8000-000000000000'];
    const segs = ids.map((id, i) => {
      const p = join(src, `${i}.ts`);
      writeFileSync(p, Buffer.from([0x47, i]));
      return { shotId: id, source: p, durationMs: 5000 + i * 5000 };
    });
    const pl = () => readFileSync(join(t.dir, 'hls', 'playlist.m3u8'), 'utf8');
    expect(syncPlaylist(t.dir, segs.slice(0, 1), false).written).toBe(true);
    const a = pl();
    expect(syncPlaylist(t.dir, segs.slice(0, 1), false).written).toBe(false); // idempotent
    syncPlaylist(t.dir, segs.slice(0, 2), false);
    const b = pl();
    expect(b.startsWith(a)).toBe(true);
    expect(b).not.toContain('ENDLIST');
    syncPlaylist(t.dir, segs, true);
    const c = pl();
    expect(c.startsWith(b)).toBe(true);
    expect(c).toMatch(/#EXTINF:15\.000,\nseg-00002-33333333\.ts\n#EXT-X-ENDLIST\n$/);
    expect(readdirSync(join(t.dir, 'hls')).sort()).toEqual(['playlist.m3u8', 'seg-00000-11111111.ts', 'seg-00001-22222222.ts', 'seg-00002-33333333.ts']);
    // A shorter prefix never removes published lines.
    syncPlaylist(t.dir, segs.slice(0, 1), false);
    expect(pl()).toBe(c);
  });

  it('play threshold (2026-12-12, after the first real film): the first ready segment, whatever the length or env', () => {
    // Was 15 s for 1 minute and 120 s for 10 minutes (amendment 1).
    expect(playThresholdMs(60, 120)).toBe(1);
    expect(playThresholdMs(600, 120)).toBe(1);
    expect(playThresholdMs(20, 120)).toBe(1);
  });
});

describe('A2 capabilities', () => {
  const listing = (names: string[]) => `Filters:\n  T.. = Timeline support\n  ------\n${names.map((n) => ` .. ${n}  A->A  x`).join('\n')}\n`;
  it('a fake -filters output without sidechaincompress is reported by name', () => {
    const miss = missingCapabilities({
      filters: listing(['scale', 'pad', 'amix']),
      encoders: 'Encoders:\n ------\n V..... libx264  x\n A..... aac  x\n V..... png x\n A..... pcm_s16le x\n',
      muxers: 'Formats:\n ---\n  E  mpegts  x\n  E  mp4 x\n  E  wav x\n  E  image2 x\n',
    });
    expect(miss.filters).toContain('sidechaincompress');
    expect(miss.encoders).toEqual([]);
    expect(miss.muxers).toEqual([]);
  });

  it.skipIf(!HAS_FFMPEG)('this Mac has every filter, encoder and muxer the code uses (real ffmpeg)', async () => {
    expect(await checkCapabilities(spawnRunner, { PATH: process.env.PATH })).toEqual({ ok: true });
  });
});
