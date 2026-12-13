import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export type SpawnResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Spawn error code, e.g. ENOENT when the binary does not exist. */
  spawnError?: string;
  timedOut?: boolean;
  aborted?: boolean;
  durationMs: number;
};

export type SpawnOptions = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called with every stdout chunk as it arrives (stream-json launches watch their tool calls live). */
  onStdout?: (chunk: string) => void;
};

/** Runs one `claude` process. Injected, so tests never start a real one. */
export type Spawner = (bin: string, args: string[], opts: SpawnOptions) => Promise<SpawnResult>;

export class RealSpawnUnderTestError extends Error {
  constructor() {
    super('The real claude spawner was called inside Vitest; tests must inject a fake spawner.');
    this.name = 'RealSpawnUnderTestError';
  }
}

/**
 * The one real spawner: args array, no shell, stdin closed, the given cwd and env only, killed on timeout or abort
 * (SIGTERM, then SIGKILL after 2 s). Refuses to run under Vitest.
 */
export const realSpawner: Spawner = (bin, args, opts) => {
  if (process.env.VITEST) return Promise.reject(new RealSpawnUnderTestError());
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | null = null;
    const finish = (r: Omit<SpawnResult, 'durationMs' | 'stdout' | 'stderr' | 'timedOut' | 'aborted'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ ...r, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', spawnError: (e as NodeJS.ErrnoException).code ?? (e as Error).message, durationMs: 0 });
      return;
    }
    const kill = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    // Re-check 2 finding A: a multi-byte character split across two chunks must never become U+FFFD (a corrupted
    // tool_use line would be a false violation): bytes are decoded with a StringDecoder that holds partial characters.
    const out = utf8Collector((text) => {
      stdout += text;
      opts.onStdout?.(text);
    });
    const err = utf8Collector((text) => (stderr += text));
    child.stdout?.on('data', out.write);
    child.stderr?.on('data', err.write);
    child.on('error', (e: NodeJS.ErrnoException) => {
      out.end();
      err.end();
      finish({ code: null, spawnError: e.code ?? e.message });
    });
    child.on('close', (code) => {
      out.end();
      err.end();
      finish({ code });
    });
  });
};

/**
 * Byte chunks -> text without ever cutting a UTF-8 character: a partial character at the end of a chunk is held until
 * the next one; `end()` flushes what is left (an incomplete last character becomes U+FFFD only at the very end).
 */
export function utf8Collector(onText: (text: string) => void): { write: (chunk: Buffer) => void; end: () => void } {
  const decoder = new StringDecoder('utf8');
  let ended = false;
  return {
    write: (chunk: Buffer) => {
      if (ended) return;
      const text = decoder.write(chunk);
      if (text) onText(text);
    },
    end: () => {
      if (ended) return;
      ended = true;
      const rest = decoder.end();
      if (rest) onText(rest);
    },
  };
}
