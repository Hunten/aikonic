import { checkCapabilities } from '../media/capabilities';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Env } from '../env';
import { isPidAlive, readLock } from '../runner/lock';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';
export type HealthCheck = { id: string; label: string; status: CheckStatus; detail: string };

export type CommandResult = { code: number | null; stdout: string; stderr: string; error?: string };
export type CommandRunner = (bin: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<CommandResult>;

export const CHECK_TIMEOUT_MS = 5000;
const GB = 1024 ** 3;

/** Default runner: spawn without a shell, stdin closed, killed after the timeout. */
export const spawnRunner: CommandRunner = (bin, args, opts) =>
  new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolvePromise({ code: null, stdout: '', stderr: '', error: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ code: null, stdout, stderr, error: `timeout after ${opts.timeoutMs} ms` });
    }, opts.timeoutMs);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => done({ code: null, stdout, stderr, error: e.message }));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });

/**
 * Environment for `claude` subprocesses (PLAN section 7): allowlist only. Never ANTHROPIC_API_KEY or
 * ANTHROPIC_BASE_URL (with -p a key would bill the API).
 * `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` is set by the app itself (never read from the parent env, never written to any
 * user settings): an `advisorModel` in the user's settings otherwise still applies under `--safe-mode` and cost more
 * than the call itself in the real run (REVIEW-PHASE2 finding 1, measured with claude 2.1.327).
 */
export const CLAUDE_FIXED_ENV = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } as const;

export function claudeEnv(env: Env, configDir = env.CLAUDE_RUNTIME_CONFIG_DIR): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...CLAUDE_FIXED_ENV };
  for (const k of ['HOME', 'PATH', 'USER'] as const) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  if (configDir) out.CLAUDE_CONFIG_DIR = configDir;
  return out;
}

function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
}

async function versionCheck(run: CommandRunner, id: string, label: string, bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<HealthCheck> {
  const r = await run(bin, args, { env, timeoutMs: CHECK_TIMEOUT_MS });
  if (r.error || r.code !== 0) {
    return { id, label, status: 'fail', detail: r.error ?? (firstLine(r.stderr) || `exit code ${r.code}`) };
  }
  return { id, label, status: 'ok', detail: firstLine(r.stdout) || firstLine(r.stderr) };
}

/** Parses `claude auth status --json`. Exported for tests. */
export function interpretClaudeAuth(r: CommandResult, now = new Date()): HealthCheck {
  const id = 'claude-auth';
  const label = 'Claude: login';
  if (r.error) return { id, label, status: 'fail', detail: r.error };
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  // Only an explicit `"loggedIn": true` counts (exit 0 with other output, e.g. a wrong binary, is not a login).
  const loggedIn = data.loggedIn === true;
  if (r.code !== 0 || !loggedIn) {
    return { id, label, status: 'fail', detail: 'Logged out: run `claude auth login`.' };
  }
  const who = [data.authMethod, data.subscriptionType].filter(Boolean).join(', ');
  const expRaw = data.loginExpiresAt ?? data.expiresAt;
  if (typeof expRaw !== 'string' && typeof expRaw !== 'number') {
    return { id, label, status: 'ok', detail: `Logged in${who ? ` (${who})` : ''}; expiry not reported.` };
  }
  const exp = new Date(expRaw);
  if (Number.isNaN(exp.getTime())) {
    return { id, label, status: 'ok', detail: `Logged in${who ? ` (${who})` : ''}; expiry unknown.` };
  }
  const days = (exp.getTime() - now.getTime()) / 86_400_000;
  const when = exp.toISOString().slice(0, 10);
  if (days <= 0) return { id, label, status: 'fail', detail: `The login expired on ${when}.` };
  if (days < 3) {
    return { id, label, status: 'warn', detail: `The login expires on ${when} (in ${days.toFixed(1)} days).` };
  }
  return { id, label, status: 'ok', detail: `Logged in${who ? ` (${who})` : ''}; expires on ${when}.` };
}

export function diskCheck(dataDir: string, freeBytes?: number): HealthCheck {
  const id = 'disk';
  const label = 'Free disk space (DATA_DIR)';
  let free = freeBytes;
  if (free === undefined) {
    try {
      mkdirSync(dataDir, { recursive: true });
      const s = statfsSync(dataDir);
      free = Number(s.bavail) * Number(s.bsize);
    } catch (e) {
      return { id, label, status: 'fail', detail: (e as Error).message };
    }
  }
  const gb = free / GB;
  const detail = `${gb.toFixed(1)} GB free`;
  if (gb < 2) return { id, label, status: 'fail', detail: `${detail} (minimum 2 GB)` };
  if (gb < 10) return { id, label, status: 'warn', detail: `${detail} (under 10 GB)` };
  return { id, label, status: 'ok', detail };
}

export function writableCheck(dataDir: string): HealthCheck {
  const id = 'data-dir';
  const label = 'DATA_DIR is writable';
  try {
    mkdirSync(dataDir, { recursive: true });
    accessSync(dataDir, constants.W_OK);
    const probe = join(dataDir, `.write-probe-${process.pid}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    return { id, label, status: 'ok', detail: resolve(dataDir) };
  } catch (e) {
    return { id, label, status: 'fail', detail: (e as Error).message };
  }
}

export function lockCheck(dataDir: string): HealthCheck {
  const id = 'runner-lock';
  const label = 'Runner (lock)';
  const info = readLock(dataDir);
  if (!info) return { id, label, status: 'ok', detail: 'No runner holds the lock.' };
  const alive = isPidAlive(info.pid);
  if (!alive) return { id, label, status: 'warn', detail: `Stale lock (pid ${info.pid} is not running); taken over at the next start.` };
  const self = info.pid === process.pid ? ' (this process)' : '';
  return { id, label, status: 'ok', detail: `pid ${info.pid}${self}, started ${info.startedAt}` };
}

export function providersCheck(env: Env): HealthCheck {
  const p = env.providers;
  const detail = `mode ${env.PROVIDER_MODE}: llm=${p.llm}, qa=${p.qa}, image=${p.image}, video=${p.video}, voice=${p.voice}, lipsync=${p.lipsync}, music=${p.music}`;
  return { id: 'providers', label: 'Providers', status: 'ok', detail };
}

/**
 * Invalid values -> fail. Secrets that are simply not set -> warn: preflight checks the machine, and the
 * secrets may be passed as environment variables when the server starts (the server itself refuses to start
 * without them).
 */
export function configCheck(issues: string[], missing: string[]): HealthCheck {
  const id = 'config';
  const label = 'Configuration (.env)';
  const real = issues.filter((i) => !missing.some((k) => i.includes(k)));
  if (real.length > 0) return { id, label, status: 'fail', detail: real.join('; ') };
  if (missing.length > 0) {
    return {
      id,
      label,
      status: 'warn',
      detail: `Not set: ${missing.join(', ')}. Put them in .env (see .env.example) or pass them as variables at start.`,
    };
  }
  return { id, label, status: 'ok', detail: 'valid' };
}

export type HealthOptions = {
  env: Env;
  dataDir: string;
  run?: CommandRunner;
  now?: Date;
  /** Issues from lenient env loading (e.g. missing APP_PASSWORD in preflight). */
  envIssues?: string[];
  /** Required variables that are not set at all (they may be passed as env vars at start). */
  envMissing?: string[];
  lastRateLimitAt?: string | null;
  freeBytes?: number;
};

/** Runs every pre-flight check (PLAN T8). Never runs `claude -p` or `--chrome`. */
export async function runHealthChecks(o: HealthOptions): Promise<HealthCheck[]> {
  const run = o.run ?? spawnRunner;
  const sysEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  const cEnv = claudeEnv(o.env);
  const [ffmpeg, ffprobe, claudeVersion, auth] = await Promise.all([
    versionCheck(run, 'ffmpeg', 'ffmpeg', 'ffmpeg', ['-hide_banner', '-version'], sysEnv),
    versionCheck(run, 'ffprobe', 'ffprobe', 'ffprobe', ['-hide_banner', '-version'], sysEnv),
    versionCheck(run, 'claude-cli', 'Claude CLI', o.env.CLAUDE_CLI_BIN, ['--version'], cEnv),
    run(o.env.CLAUDE_CLI_BIN, ['auth', 'status', '--json'], { env: cEnv, timeoutMs: CHECK_TIMEOUT_MS }).then((r) =>
      interpretClaudeAuth(r, o.now),
    ),
  ]);
  const caps: HealthCheck =
    ffmpeg.status === 'fail'
      ? { id: 'ffmpeg-caps', label: 'ffmpeg filters/encoders', status: 'skipped', detail: 'ffmpeg is not available.' }
      : await checkCapabilities(run, sysEnv).then((r) =>
          r.ok
            ? { id: 'ffmpeg-caps', label: 'ffmpeg filters/encoders', status: 'ok' as const, detail: 'every filter, encoder and muxer the app uses is present' }
            : { id: 'ffmpeg-caps', label: 'ffmpeg filters/encoders', status: 'fail' as const, detail: r.detail },
        );
  const checks: HealthCheck[] = [];
  checks.push(configCheck(o.envIssues ?? [], o.envMissing ?? []));
  checks.push(ffmpeg, ffprobe, caps, claudeVersion, auth);
  checks.push(diskCheck(o.dataDir, o.freeBytes), writableCheck(o.dataDir), lockCheck(o.dataDir), providersCheck(o.env));
  checks.push({
    id: 'claude-chrome',
    label: 'Claude in Chrome extension',
    status: 'skipped',
    detail: 'Checked in Phase 4 (--chrome is not run now).',
  });
  checks.push({
    id: 'rate-limit',
    label: 'Last Claude usage limit',
    status: 'ok',
    detail: o.lastRateLimitAt ? o.lastRateLimitAt : 'none recorded',
  });
  return checks;
}
