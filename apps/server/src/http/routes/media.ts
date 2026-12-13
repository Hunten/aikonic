import { createReadStream, lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '@serial/core/db/client';
import { getEpisode } from '@serial/core/db/repos/episodes';
import { ensureCard } from '@serial/core/media/card';
import { createMediaKit, type MediaKit } from '@serial/core/media/ffmpeg';
import { HLS_DIR, PLAYLIST_NAME, SEGMENT_FILE_RE } from '@serial/core/media/hls';
import { episodeDir } from '@serial/core/runner/files';
import { HttpError } from '../errors';

/**
 * HLS files (PLAN-PHASE3 D). Under /api, so deny-by-default auth applies (the admin cookie alone gets 401). No path
 * traversal by construction: the episode id is the UUID of an existing episode, the file name matches a fixed pattern,
 * the resolved path stays inside `hls/` and must be a regular file (lstat: a symlink is refused). Everything else 404.
 * Fastify answers HEAD from the GET route (exposeHeadRoutes).
 */
const Uuid = z.string().uuid();

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multi-range or malformed: plain 200
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    const n = Number(b);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

export function registerMediaRoutes(app: FastifyInstance, deps: { db: Db; dataDir: string; cardKit?: MediaKit }): void {
  let kit = deps.cardKit ?? null;
  /**
   * Card picture of a generated episode (owner requirement 2026-12-12): site session only (deny-by-default under /api;
   * the admin cookie alone gets 401), made on first request from the first good start frame (else the first segment).
   * 404 until a source exists. Fixed file name, the episode must exist; nothing from the request reaches a path.
   */
  app.get('/api/media/:episodeId/card.avif', async (req, reply) => {
    const { episodeId } = req.params as { episodeId?: string };
    const notFound = () => new HttpError(404, 'not_found', 'Not found.');
    if (!Uuid.safeParse(episodeId).success || !getEpisode(deps.db, episodeId!)) throw notFound();
    kit ??= createMediaKit({ concurrency: 1 });
    const path = await ensureCard(kit, deps.db, deps.dataDir, episodeId!);
    if (!path) throw notFound();
    let st;
    try {
      st = lstatSync(path);
    } catch {
      throw notFound();
    }
    if (!st.isFile()) throw notFound();
    reply.header('Content-Type', 'image/avif');
    // The URL carries the source key (?v=): a new source is a new URL.
    reply.header('Cache-Control', 'private, max-age=86400');
    reply.header('Content-Length', String(st.size));
    return reply.send(createReadStream(path));
  });

  app.get('/api/media/:episodeId/hls/:file', async (req, reply) => {
    const { episodeId, file } = req.params as { episodeId?: string; file?: string };
    const notFound = () => new HttpError(404, 'not_found', 'Not found.');
    if (!Uuid.safeParse(episodeId).success || typeof file !== 'string') throw notFound();
    if (file !== PLAYLIST_NAME && !SEGMENT_FILE_RE.test(file)) throw notFound();
    if (!getEpisode(deps.db, episodeId!)) throw notFound();
    const dir = resolve(episodeDir(deps.dataDir, episodeId!), HLS_DIR);
    const path = resolve(join(dir, file));
    if (!path.startsWith(dir + sep)) throw notFound();
    let st;
    try {
      st = lstatSync(path);
    } catch {
      throw notFound();
    }
    if (!st.isFile()) throw notFound();
    const playlist = file === PLAYLIST_NAME;
    reply.header('Content-Type', playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
    reply.header('Cache-Control', playlist ? 'no-store' : 'private, max-age=31536000, immutable');
    reply.header('Accept-Ranges', 'bytes');
    const range = parseRange(req.headers.range, st.size);
    if (range === 'unsatisfiable') {
      reply.header('Content-Range', `bytes */${st.size}`);
      return reply.status(416).type('application/json; charset=utf-8').send({ error: { code: 'range_not_satisfiable', message: 'Range not satisfiable.' } });
    }
    if (range) {
      reply.status(206);
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${st.size}`);
      reply.header('Content-Length', String(range.end - range.start + 1));
      return reply.send(createReadStream(path, { start: range.start, end: range.end }));
    }
    reply.header('Content-Length', String(st.size));
    return reply.send(createReadStream(path));
  });
}
