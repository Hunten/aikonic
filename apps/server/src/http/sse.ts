import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db, EventRow } from '@serial/core/db/client';
import { toAppEvent, type AppEvent } from '@serial/core/db/repos/events';
import { securityHeaders } from './headers';

export const HEARTBEAT_MS = 20_000;

/** Tracks open streams so shutdown can end them (otherwise app.close() waits forever). */
export class SseHub {
  private readonly streams = new Set<() => void>();
  add(close: () => void): void {
    this.streams.add(close);
  }
  remove(close: () => void): void {
    this.streams.delete(close);
  }
  closeAll(): void {
    for (const c of [...this.streams]) c();
    this.streams.clear();
  }
  get size(): number {
    return this.streams.size;
  }
}

function format(row: EventRow, project: (row: EventRow) => AppEvent | null): string | null {
  const ev = project(row);
  return ev ? `id: ${row.id}\nevent: ${row.type}\ndata: ${JSON.stringify(ev)}\n\n` : null;
}

/** Last-Event-ID header (reconnect) or ?after= query (first connect from a known point). */
export function lastEventIdOf(req: FastifyRequest): number | null {
  const h = req.headers['last-event-id'];
  const q = (req.query as { after?: string } | undefined)?.after;
  const raw = (Array.isArray(h) ? h[0] : h) ?? q;
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Opens an SSE stream: replays rows after `afterId` (if given), then forwards live rows that pass `filter`.
 * Replay and subscription happen in the same synchronous block, and `lastSent` guards against duplicates,
 * so each event is delivered exactly once.
 */
export function openSse(opts: {
  req: FastifyRequest;
  reply: FastifyReply;
  db: Db;
  hub: SseHub;
  afterId: number | null;
  replay: (afterId: number) => EventRow[];
  currentMaxId: () => number;
  filter: (row: EventRow) => boolean;
  /** What a row becomes on this stream (site streams: `toSiteEvent`, an allowlist per event type); default all of it. */
  project?: (row: EventRow) => AppEvent | null;
  heartbeatMs?: number;
}): void {
  const { req, reply, db, hub } = opts;
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    ...securityHeaders(req.protocol === 'https'),
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  let lastSent = opts.afterId ?? opts.currentMaxId();
  const send = (row: EventRow) => {
    if (row.id <= lastSent || !opts.filter(row)) return;
    lastSent = row.id;
    const text = format(row, opts.project ?? toAppEvent);
    if (text) res.write(text);
  };
  if (opts.afterId !== null) {
    // Page through the whole backlog so a client that was away long misses nothing.
    for (;;) {
      const page = opts.replay(lastSent);
      if (page.length === 0) break;
      const before = lastSent;
      for (const row of page) send(row);
      if (lastSent === before) lastSent = page[page.length - 1]!.id; // rows filtered out: skip past them
    }
  }
  const onEvent = (row: EventRow) => send(row);
  db.bus.on('event', onEvent);

  const heartbeat = setInterval(() => res.write(': ping\n\n'), opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref?.();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    db.bus.off('event', onEvent);
    hub.remove(close);
    if (!res.writableEnded) res.end();
  };
  hub.add(close);
  req.raw.on('close', close);
}
