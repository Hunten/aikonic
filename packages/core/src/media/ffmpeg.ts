import { spawn } from 'node:child_process';

/**
 * ffmpeg / ffprobe runner (PLAN-PHASE3 A1). Argument arrays only (no shell); `-nostdin -y` always; the child is
 * killed on abort or timeout; the error carries the stderr tail. A global semaphore caps parallel ffmpeg processes
 * (`CONCURRENCY_FFMPEG`). `MediaKit` bundles these so tests can inject a fake that writes small files.
 */

export class FfmpegError extends Error {
  constructor(
    msg: string,
    public readonly stderrTail: string,
  ) {
    super(stderrTail ? `${msg}: ${stderrTail}` : msg);
    this.name = 'FfmpegError';
  }
}

export class FfmpegAbortedError extends Error {
  constructor() {
    super('ffmpeg was aborted');
    this.name = 'FfmpegAbortedError';
  }
}

export type RunOpts = { signal?: AbortSignal; timeoutMs?: number };

export type ProbeStream = {
  index: number;
  codec_type: 'video' | 'audio' | string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
  nb_read_packets?: string;
};
export type ProbeResult = {
  streams: ProbeStream[];
  format?: { duration?: string; format_name?: string };
  packets?: { stream_index?: number; pts_time?: string; flags?: string }[];
};

export interface MediaKit {
  runFfmpeg(args: string[], opts?: RunOpts): Promise<void>;
  /** ffprobe -of json with `-show_streams -show_format` plus `extra` arguments, parsed. */
  ffprobeJson(path: string, extra?: string[], opts?: RunOpts): Promise<ProbeResult>;
}

/** Simple counting semaphore. */
export class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new FfmpegAbortedError();
    if (this.active < this.max) {
      this.active++;
      return () => this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = this.queue.indexOf(go);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new FfmpegAbortedError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(go);
    });
    this.active++;
    return () => this.release();
  }
  private release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

const TAIL = 600;

function exec(bin: string, args: string[], opts: RunOpts, wantStdout: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new FfmpegAbortedError());
    const child = spawn(bin, args, { stdio: ['ignore', wantStdout ? 'pipe' : 'ignore', 'pipe'] });
    let out = '';
    let err = '';
    let done = false;
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      err = (err + d).slice(-4 * TAIL);
    });
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    };
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs)
      : null;
    const onAbort = () => kill();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    child.on('error', (e) => finish(() => reject(new FfmpegError(`${bin} could not start (${e.message})`, ''))));
    child.on('close', (code, sig) =>
      finish(() => {
        if (opts.signal?.aborted) return reject(new FfmpegAbortedError());
        if (timedOut) return reject(new FfmpegError(`${bin} timed out after ${opts.timeoutMs} ms`, err.trim().slice(-TAIL)));
        if (code === 0) return resolve(out);
        reject(new FfmpegError(`${bin} exited with ${code ?? sig}`, err.trim().slice(-TAIL)));
      }),
    );
  });
}

export function createMediaKit(o: { concurrency: number; ffmpegBin?: string; ffprobeBin?: string; timeoutMs?: number }): MediaKit {
  const sem = new Semaphore(Math.max(1, o.concurrency));
  const ffmpeg = o.ffmpegBin ?? 'ffmpeg';
  const ffprobe = o.ffprobeBin ?? 'ffprobe';
  const defTimeout = o.timeoutMs ?? 5 * 60_000;
  return {
    async runFfmpeg(args, opts = {}) {
      const release = await sem.acquire(opts.signal);
      try {
        await exec(ffmpeg, ['-nostdin', '-y', '-hide_banner', '-v', 'error', ...args], { timeoutMs: defTimeout, ...opts }, false);
      } finally {
        release();
      }
    },
    async ffprobeJson(path, extra = [], opts = {}) {
      const out = await exec(
        ffprobe,
        ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', ...extra, path],
        { timeoutMs: 60_000, ...opts },
        true,
      );
      return JSON.parse(out) as ProbeResult;
    },
  };
}

/** Duration in ms from a probe (format duration, else the longest stream). */
export function probeDurationMs(p: ProbeResult): number {
  const d = Number(p.format?.duration ?? NaN);
  if (Number.isFinite(d)) return Math.round(d * 1000);
  const s = Math.max(0, ...p.streams.map((x) => Number(x.duration ?? 0)));
  return Math.round(s * 1000);
}
