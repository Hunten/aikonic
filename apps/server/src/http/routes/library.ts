import { createReadStream, lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getAd, getIntro, LIBRARY_FILES, listLibrary, type IntroItem, type LibraryFile } from '@serial/core/media/library';
import { HttpError } from '../errors';
import { parseRange } from './media';

/**
 * Library items (PLAN-WATCH W1). Both routes are under /api and not public, so the default-deny hook asks for the
 * site session (the admin cookie alone gets 401). The slug must be one of the scanned, valid items; the file name one
 * of a fixed set; the resolved path stays inside the item folder and must be a regular file (lstat: a symlink is
 * refused). Everything else is 404 without the bytes. Progressive MP4 with single Range requests (206 / 416).
 */
/** One regular file with single Range support (206 / 416). The caller has checked the path. */
function sendRanged(req: FastifyRequest, reply: FastifyReply, path: string, size: number, type: string) {
  reply.header('Content-Type', type);
  reply.header('Cache-Control', 'private, max-age=3600');
  reply.header('Accept-Ranges', 'bytes');
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    reply.header('Content-Range', `bytes */${size}`);
    return reply.status(416).type('application/json; charset=utf-8').send({ error: { code: 'range_not_satisfiable', message: 'Range not satisfiable.' } });
  }
  if (range) {
    reply.status(206);
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    reply.header('Content-Length', String(range.end - range.start + 1));
    return reply.send(createReadStream(path, { start: range.start, end: range.end }));
  }
  reply.header('Content-Length', String(size));
  return reply.send(createReadStream(path));
}

export function registerLibraryRoutes(app: FastifyInstance, deps: { dataDir: string }): void {
  /**
   * The AIKONIC intro (owner requirement 2026-12-12): its own fixed route, site session only (default-deny hook), never
   * listed. `intro` in `/api/library` tells the player whether to play it (null: the film starts directly).
   */
  const sendHidden = (req: FastifyRequest, reply: FastifyReply, item: IntroItem | null) => {
    if (!item) throw new HttpError(404, 'not_found', 'Not found.');
    let st;
    try {
      st = lstatSync(item.path);
    } catch {
      throw new HttpError(404, 'not_found', 'Not found.');
    }
    if (!st.isFile()) throw new HttpError(404, 'not_found', 'Not found.');
    return sendRanged(req, reply, item.path, st.size, 'video/mp4');
  };
  app.get('/api/intro/video.mp4', async (req, reply) => sendHidden(req, reply, getIntro(deps.dataDir)));
  /**
   * The "YOUR AD HERE" waiting loop (DECISIONS 2026-12-12 night, item 12): two fixed routes, site session only
   * (default-deny hook), never listed; `ad` in `/api/library` tells the player which exist.
   */
  app.get('/api/ad/landscape.mp4', async (req, reply) => sendHidden(req, reply, getAd(deps.dataDir, 'landscape')));
  app.get('/api/ad/portrait.mp4', async (req, reply) => sendHidden(req, reply, getAd(deps.dataDir, 'portrait')));

  app.get('/api/library', async () => ({
    intro: (() => {
      const i = getIntro(deps.dataDir);
      return i ? { src: '/api/intro/video.mp4', durationMs: i.durationMs } : null;
    })(),
    ad: (() => {
      const l = getAd(deps.dataDir, 'landscape');
      const p = getAd(deps.dataDir, 'portrait');
      if (!l && !p) return null;
      return {
        landscape: l ? { src: '/api/ad/landscape.mp4', durationMs: l.durationMs } : null,
        portrait: p ? { src: '/api/ad/portrait.mp4', durationMs: p.durationMs } : null,
      };
    })(),
    items: listLibrary(deps.dataDir).map((i) => ({
      slug: i.slug,
      kind: i.kind,
      texts: i.texts,
      durationMs: i.durationMs,
      width: i.width,
      height: i.height,
      hasPoster: i.hasPoster,
      hasBackdrop: i.hasBackdrop,
    })),
  }));

  app.get('/api/library/:slug/:file', async (req, reply) => {
    const { slug, file } = req.params as { slug?: string; file?: string };
    const notFound = () => new HttpError(404, 'not_found', 'Not found.');
    if (typeof slug !== 'string' || typeof file !== 'string') throw notFound();
    if (!Object.hasOwn(LIBRARY_FILES, file)) throw notFound();
    const item = listLibrary(deps.dataDir).find((i) => i.slug === slug);
    if (!item) throw notFound();
    const dir = resolve(item.dir);
    const path = resolve(join(dir, file));
    if (!path.startsWith(dir + sep)) throw notFound();
    let st;
    try {
      st = lstatSync(path);
    } catch {
      throw notFound();
    }
    if (!st.isFile()) throw notFound();
    return sendRanged(req, reply, path, st.size, LIBRARY_FILES[file as LibraryFile]);
  });
}
