import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SpawnOptions, SpawnResult, Spawner } from '../src/providers/claude-cli/spawner';

/** Fake `claude` for tests (PLAN-NEXT B9). Answers come from `test/fixtures/claude/*.json` (synthesized, unverified). */
const FIXTURES = fileURLToPath(new URL('./fixtures/claude/', import.meta.url));

export function envelope(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`${FIXTURES}${name}.json`, 'utf8')) as Record<string, unknown>;
}

export type FakeAnswer =
  | string // fixture name -> exit 0 (or 1 when is_error) with that envelope on stdout
  | { envelope: Record<string, unknown>; code?: number }
  | { stdout: string; stderr?: string; code: number | null }
  | { timedOut: true }
  | { spawnError: string }
  | { hang: true }; // waits until aborted

export type FakeCall = { bin: string; args: string[]; opts: SpawnOptions; kind: 'auth' | 'bible' | 'chunk' | 'trailer'; chunk?: number; repair: boolean; cwdEmpty: boolean };

/** What a `-p` call is for, from its prompt (see screenplay/prompts.ts). */
function kindOf(args: string[]): Pick<FakeCall, 'kind' | 'chunk' | 'repair'> {
  if (args[0] === 'auth') return { kind: 'auth', repair: false };
  const prompt = args[1] ?? '';
  const repair = prompt.includes('Your previous answer broke these rules');
  if (prompt.startsWith('Write the whole trailer')) return { kind: 'trailer', repair };
  const m = /^Write the shots of part (\d+) of/.exec(prompt);
  if (m) return { kind: 'chunk', chunk: Number(m[1]) - 1, repair };
  return { kind: 'bible', repair };
}

/**
 * A scripted fake spawner. `answer(call)` picks the answer for each `-p` call; `auth status` answers "logged in"
 * unless `loggedOut` is set. Records every call.
 */
export function fakeClaude(answer: (c: FakeCall, n: number) => FakeAnswer, o: { loggedOut?: boolean } = {}) {
  const calls: FakeCall[] = [];
  let n = 0;
  const spawner: Spawner = async (bin, args, opts) => {
    const k = kindOf(args);
    let cwdEmpty = false;
    try {
      cwdEmpty = readdirSync(opts.cwd).length === 0;
    } catch {
      cwdEmpty = false;
    }
    const call: FakeCall = { bin, args, opts, ...k, cwdEmpty };
    calls.push(call);
    if (k.kind === 'auth') {
      const env = envelope(o.loggedOut ? 'auth-status-logged-out' : 'auth-status-logged-in');
      return { code: o.loggedOut ? 1 : 0, stdout: JSON.stringify(env), stderr: '', durationMs: 5 };
    }
    const a = answer(call, n++);
    return toResult(a, opts);
  };
  return { spawner, calls, pCalls: () => calls.filter((c) => c.kind !== 'auth') };
}

function toResult(a: FakeAnswer, opts: SpawnOptions): Promise<SpawnResult> | SpawnResult {
  if (typeof a === 'string') a = { envelope: envelope(a) };
  if ('envelope' in a) {
    const code = a.code ?? (a.envelope.is_error === true ? 1 : 0);
    return { code, stdout: JSON.stringify(a.envelope), stderr: '', durationMs: 20 };
  }
  if ('timedOut' in a) return { code: null, stdout: '', stderr: '', timedOut: true, durationMs: 600_000 };
  if ('spawnError' in a) return { code: null, stdout: '', stderr: '', spawnError: a.spawnError, durationMs: 0 };
  if ('hang' in a) {
    return new Promise((resolve) => {
      const done = () => resolve({ code: null, stdout: '', stderr: '', aborted: true, durationMs: 50 });
      if (opts.signal?.aborted) done();
      else opts.signal?.addEventListener('abort', done, { once: true });
    });
  }
  return { code: a.code, stdout: a.stdout, stderr: a.stderr ?? '', durationMs: 10 };
}

/** Answers every call with the matching success fixture for a 60 s or 600 s episode. */
export function happy(target: 60 | 600) {
  return (c: FakeCall): FakeAnswer => (c.kind === 'trailer' ? 'trailer-60' : c.kind === 'bible' ? `bible-${target}` : `chunk-${target}-${c.chunk}`);
}
