import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/client';
import { listStartFramesInFilmOrder } from '../db/repos/steps';
import { episodeDir, writeFileAtomic } from '../runner/files';
import type { MediaKit } from './ffmpeg';
import { HLS_DIR, SEGMENT_FILE_RE } from './hls';

/**
 * Card picture of a generated episode (owner requirement 2026-12-12): a 2:3 AVIF (480x720, like the library posters)
 * made from the episode's first good start frame in film order, else from the first frame of its first HLS segment.
 * It exists as soon as one of those exists (also while the film is generating) and follows the earliest source: when
 * shot 1's frame arrives after shot 3's, the card is made again. Kept in the episode folder (deleted with it), served
 * only to a site session (`/api/media/:id/card.avif`). Made lazily by the server on the first request (also for films
 * made before this existed); nothing is bought, only ffmpeg runs.
 */
export const CARD_FILE = 'card.avif';
const CARD_META = 'card.json';
export const CARD_W = 480;
export const CARD_H = 720;

export type CardSource = { kind: 'image' | 'video'; path: string; key: string };

/** The source for every episode with one, in one query (+ a folder listing only for episodes without a frame). */
export function cardSources(db: Db, dataDir: string, episodeIds: string[]): Map<string, CardSource> {
  const out = new Map<string, CardSource>();
  const frames = listStartFramesInFilmOrder(db, episodeIds.length === 1 ? episodeIds[0] : undefined);
  const wanted = new Set(episodeIds);
  for (const f of frames) {
    if (!wanted.has(f.episodeId) || out.has(f.episodeId)) continue;
    if (!isFile(f.outputPath)) continue;
    out.set(f.episodeId, { kind: 'image', path: f.outputPath, key: `f${f.stepId.replace(/-/g, '').slice(0, 12)}` });
  }
  for (const id of episodeIds) {
    if (out.has(id)) continue;
    const seg = firstSegment(join(episodeDir(dataDir, id), HLS_DIR));
    if (seg) out.set(id, { kind: 'video', path: seg, key: `s${seg.slice(-16, -3).replace(/[^0-9a-f]/gi, '')}` });
  }
  return out;
}

export function cardSource(db: Db, dataDir: string, episodeId: string): CardSource | null {
  return cardSources(db, dataDir, [episodeId]).get(episodeId) ?? null;
}

/** Site URL of the card (the key changes the URL when the source changes). */
export const cardUrl = (episodeId: string, s: CardSource) => `/api/media/${episodeId}/card.avif?v=${s.key}`;

function firstSegment(dir: string): string | null {
  try {
    const f = readdirSync(dir)
      .filter((n) => SEGMENT_FILE_RE.test(n))
      .sort()[0];
    return f && isFile(join(dir, f)) ? join(dir, f) : null;
  } catch {
    return null;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** ffmpeg arguments (output last) for the 2:3 AVIF card. */
export function cardArgs(src: CardSource, out: string): string[] {
  return [
    ...(src.kind === 'video' ? ['-ss', '0.4'] : []),
    '-i',
    src.path,
    '-frames:v',
    '1',
    '-an',
    '-vf',
    `crop='min(iw,ih*2/3)':'min(ih,iw*3/2)',scale=${CARD_W}:${CARD_H},format=yuv420p`,
    '-c:v',
    'libsvtav1',
    '-crf',
    '35',
    '-svtav1-params',
    'loglevel=0',
    '-f',
    'avif',
    out,
  ];
}

const pending = new Map<string, Promise<string | null>>();

/**
 * The card file of an episode, made (again) when missing or when its source changed. One run per episode at a time;
 * written to a temp file and renamed. Returns null when there is no source yet or ffmpeg fails.
 */
export function ensureCard(kit: MediaKit, db: Db, dataDir: string, episodeId: string): Promise<string | null> {
  const src = cardSource(db, dataDir, episodeId);
  if (!src) return Promise.resolve(null);
  const dir = episodeDir(dataDir, episodeId);
  const out = join(dir, CARD_FILE);
  const metaPath = join(dir, CARD_META);
  try {
    if (existsSync(out) && (JSON.parse(readFileSync(metaPath, 'utf8')) as { key?: string }).key === src.key) return Promise.resolve(out);
  } catch {
    /* no or bad meta: make it again */
  }
  const running = pending.get(episodeId);
  if (running) return running;
  const p = (async () => {
    const tmp = join(dir, `card.${process.pid}.${Date.now()}.tmp.avif`);
    try {
      await kit.runFfmpeg(cardArgs(src, tmp), { timeoutMs: 30_000 });
      renameSync(tmp, out);
      writeFileAtomic(metaPath, JSON.stringify({ key: src.key }));
      return out;
    } catch {
      return null;
    } finally {
      rmSync(tmp, { force: true });
    }
  })().finally(() => pending.delete(episodeId));
  pending.set(episodeId, p);
  return p;
}
