import { closeSync, createWriteStream, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { DOWNLOAD_HOSTS } from './tools';

/** Downloads a result file to `outPath` (via `<outPath>.tmp`, then rename). Injected, so tests never touch the network. */
export type Fetcher = (url: string, outPath: string, signal?: AbortSignal) => Promise<void>;

export const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_REDIRECTS = 3;
/** A whole download may take this long (REVIEW-PIPELINE LATER: a stalled CDN must not hold the step and its slot forever). */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * A result file must be media, never a page or a playlist: a text Content-Type is refused before reading, and the first
 * bytes are checked after (HTML, JSON or an HLS/M3U playlist would let ffmpeg follow URLs inside it).
 */
export function checkContentType(type: string | null): void {
  const t = (type ?? '').toLowerCase();
  if (/^text\/|html|json|xml|mpegurl|javascript/.test(t)) throw new DownloadRefusedError(`The result is not a media file (${t}).`);
}
export function checkMediaBytes(head: Buffer): void {
  const s = head.toString('latin1').replace(/^\uFEFF/, '').trimStart();
  if (s.length === 0) throw new DownloadRefusedError('The result file is empty.');
  if (/^(#EXTM3U|<|\{|\[|ffconcat)/i.test(s)) throw new DownloadRefusedError('The result is a text document, not a media file.');
}

export class DownloadRefusedError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'DownloadRefusedError';
  }
}

/** https only, host on the allowlist (or a subdomain of it), no credentials or odd ports. */
export function checkDownloadUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DownloadRefusedError('The result URL is not a valid URL.');
  }
  if (u.protocol !== 'https:') throw new DownloadRefusedError(`Only https downloads are allowed (got ${u.protocol}).`);
  if (u.username || u.password) throw new DownloadRefusedError('The result URL carries credentials.');
  if (u.port && u.port !== '443') throw new DownloadRefusedError('The result URL uses an unexpected port.');
  const host = u.hostname.toLowerCase();
  if (!DOWNLOAD_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    throw new DownloadRefusedError(`The result host ${host} is not on the download allowlist.`);
  }
  return u;
}

export class RealFetchUnderTestError extends Error {
  constructor() {
    super('The real fetcher was called inside Vitest; tests must inject a fake fetcher.');
    this.name = 'RealFetchUnderTestError';
  }
}

/** The real fetcher: global fetch, redirects followed by hand (each hop re-checked), size cap, *.tmp then rename. */
export const realFetcher: Fetcher = async (url, outPath, signal) => {
  if (process.env.VITEST) throw new RealFetchUnderTestError();
  let current = checkDownloadUrl(url);
  let res: Response | null = null;
  const limit = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  signal = signal ? AbortSignal.any([signal, limit]) : limit;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    res = await fetch(current, { redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`Redirect without a location (${res.status}).`);
      current = checkDownloadUrl(new URL(loc, current).toString());
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) throw new Error(`Download failed with HTTP ${res?.status ?? '?'}.`);
  checkContentType(res.headers.get('content-type'));
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_DOWNLOAD_BYTES) throw new DownloadRefusedError(`The result is too large (${len} bytes).`);
  const tmp = `${outPath}.tmp`;
  let seen = 0;
  const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
  body.on('data', (c: Buffer) => {
    seen += c.length;
    if (seen > MAX_DOWNLOAD_BYTES) body.destroy(new DownloadRefusedError('The result is too large.'));
  });
  try {
    await pipeline(body, createWriteStream(tmp), { signal });
    const head = Buffer.alloc(64);
    const fd = openSync(tmp, 'r');
    try {
      checkMediaBytes(head.subarray(0, readSync(fd, head, 0, 64, 0)));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, outPath);
  } finally {
    rmSync(tmp, { force: true });
  }
};
