import { useEffect, useRef } from 'react';
import type { AppEvent } from './api';

const TYPES = ['episode.status', 'chunk.status', 'shot.status', 'step.status', 'cost.updated', 'screenplay.progress', 'media.updated', 'shot.split', 'runner.state', 'health.changed', 'log'];

/**
 * Subscribes to an SSE endpoint. EventSource reconnects by itself and sends Last-Event-ID, so the server
 * replays what was missed. `after` (from the last REST fetch) makes the first connect gap-free too.
 */
export function useEventStream(path: string | null, after: number | null, onEvent: (e: AppEvent) => void): void {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    if (!path || after === null) return;
    const url = `/api${path}${path.includes('?') ? '&' : '?'}after=${after}`;
    const es = new EventSource(url, { withCredentials: true });
    const listener = (msg: MessageEvent<string>) => {
      try {
        handler.current(JSON.parse(msg.data) as AppEvent);
      } catch {
        // ignore malformed messages
      }
    };
    for (const t of TYPES) es.addEventListener(t, listener as EventListener);
    return () => es.close();
    // Re-subscribing on every `after` change would replay; connect once per path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, after === null]);
}

/** Coalesces bursts of events into one refresh. */
export function useThrottled(fn: () => void, ms = 300): () => void {
  const timer = useRef<number | null>(null);
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return () => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      latest.current();
    }, ms);
  };
}
