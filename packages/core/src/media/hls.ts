import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../runner/files';

/**
 * Live HLS playlist (PLAN section 14, PLAN-PHASE3 A6). One MPEG-TS segment per shot, EVENT playlist that only grows
 * (append-only text), `#EXT-X-DISCONTINUITY` before every shot, `#EXT-X-ENDLIST` only when the episode ended.
 */
export const TARGET_DURATION_SEC = 10;
export const HLS_DIR = 'hls';
export const PLAYLIST_NAME = 'playlist.m3u8';
export const SEGMENT_FILE_RE = /^seg-\d{5}-[0-9a-f]{8}\.ts$/;

/**
 * Play threshold (owner requirement after the first real film, 2026-12-12; was amendment 1's 15 s / 120 s): the film
 * becomes playable with its FIRST ready segment. The watch page plays the AIKONIC intro as filler until then, and the
 * scheduler gives the earliest shots the first free slots so that segment comes as early as possible.
 * The arguments are kept for callers; neither raises the threshold any more.
 */
export const FIRST_SEGMENT_THRESHOLD_MS = 1;
export function playThresholdMs(_targetSec?: number, _firstPlayThresholdSec?: number): number {
  return FIRST_SEGMENT_THRESHOLD_MS;
}

export type PlaylistSegment = { file: string; durationMs: number };
export type SourceSegment = { shotId: string; source: string; durationMs: number };

export function segmentName(position: number, shotId: string): string {
  const short = shotId.replace(/-/g, '').slice(0, 8).toLowerCase();
  return `seg-${String(position).padStart(5, '0')}-${short}.ts`;
}

export function renderPlaylist(segments: PlaylistSegment[], ended: boolean): string {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${TARGET_DURATION_SEC}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-START:TIME-OFFSET=0',
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];
  for (const s of segments) {
    lines.push('#EXT-X-DISCONTINUITY', `#EXTINF:${(s.durationMs / 1000).toFixed(3)},`, s.file);
  }
  if (ended) lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

/**
 * Copies every missing segment into `hls/` (`.tmp` + rename), then rewrites the playlist the same way. Synchronous,
 * so two calls never interleave. The segments are the READY prefix in episode order, recomputed from the database by
 * the caller, so the playlist is a pure function of the DB and a crash between commit and write heals on the next call.
 * Never removes an existing line: when `segments` is shorter than what is already published (cannot happen in normal
 * operation), the old playlist is kept.
 */
export function syncPlaylist(episodeDir: string, segments: SourceSegment[], ended: boolean): { written: boolean; segments: number } {
  const dir = join(episodeDir, HLS_DIR);
  const list: PlaylistSegment[] = [];
  for (const [i, s] of segments.entries()) {
    const file = segmentName(i, s.shotId);
    const dest = join(dir, file);
    if (!existsSync(dest)) {
      // The prefix stops at a missing source (it heals when the shot re-mixes).
      if (!s.source || !existsSync(s.source)) break;
      mkdirSync(dir, { recursive: true });
      copyFileSync(s.source, `${dest}.tmp`);
      renameSync(`${dest}.tmp`, dest);
    }
    list.push({ file, durationMs: s.durationMs });
  }
  const path = join(dir, PLAYLIST_NAME);
  const old = existsSync(path) ? readFileSync(path, 'utf8') : null;
  // No segment to publish (e.g. an episode made by the file-less mock): no playlist, so no player loads an empty one.
  if (list.length === 0 && old === null) return { written: false, segments: 0 };
  const text = renderPlaylist(list, ended && list.length === segments.length);
  if (old === text) return { written: false, segments: list.length };
  const oldBody = old?.replace(/#EXT-X-ENDLIST\n$/, '') ?? '';
  if (old !== null && !text.startsWith(oldBody)) return { written: false, segments: list.length };
  writeFileAtomic(path, text);
  return { written: true, segments: list.length };
}

/** What the published playlist holds now (episode detail `media`): segments, their total length, ENDLIST. */
export function readPlaylistState(episodeDir: string): { availableMs: number; segments: number; ended: boolean } {
  const path = join(episodeDir, HLS_DIR, PLAYLIST_NAME);
  if (!existsSync(path)) return { availableMs: 0, segments: 0, ended: false };
  const text = readFileSync(path, 'utf8');
  let ms = 0;
  let n = 0;
  for (const m of text.matchAll(/^#EXTINF:([\d.]+),/gm)) {
    ms += Math.round(Number(m[1]) * 1000);
    n++;
  }
  return { availableMs: ms, segments: n, ended: /^#EXT-X-ENDLIST$/m.test(text) };
}
