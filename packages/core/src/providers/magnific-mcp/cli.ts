import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import type { Env } from '../../env';
import { claudeEnv } from '../../health/checks';
import { writeFileAtomic } from '../../runner/files';
import { jsonSchemaOf } from '../../screenplay/llm';
import { classifyFailure, shortError } from '../claude-cli/errors';
import { usageOf } from '../claude-cli/provider';
import { realSpawner, type SpawnResult, type Spawner } from '../claude-cli/spawner';
import { NeedsHumanError, RateLimitError, StepInterruptedError, type LlmCallRecord, type LlmUsage } from '../types';
import { STRUCTURED_OUTPUT_TOOL, StreamWatcher, type StreamState, type ToolCall } from './stream';
import { MCP_CONFIG } from './tools';

/**
 * Shared runner of the `claude -p` calls that drive the Magnific MCP (DECISIONS 2026-12-12 late evening). Verified flag
 * set (2026-12-12): only the Magnific server is loaded (`--strict-mcp-config --mcp-config <file>`), no built-in tools,
 * `--restricted`, no session file; `--safe-mode` is NOT used because it disables MCP. Env allowlist HOME PATH USER plus
 * the two fixed switches; stdin closed (spawner); a fresh empty cwd per launch. Every launch is reported through
 * `onCall` (stored in `llm_calls` with purpose `mcp:<ops>:<phase>`). No secret is logged: the raw envelope goes to the
 * episode's `llm/` folder only when a log dir is given, never the prompt.
 */

/** Child env keys this adapter sets itself (never taken from the parent env). */
export const MCP_FIXED_ENV = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' } as const;

export function mcpEnv(env: Env): NodeJS.ProcessEnv {
  return { ...claudeEnv(env), ...MCP_FIXED_ENV };
}

export function mcpArgs(a: {
  prompt: string;
  schema: Record<string, unknown>;
  model: string;
  mcpConfigPath: string;
  allowedTools: string[];
  maxTurns: number;
}): string[] {
  if (a.prompt.startsWith('-')) throw new Error('a prompt must not start with "-"');
  if (a.allowedTools.length === 0 || a.allowedTools.some((t) => !/^mcp__magnific__[a-z0-9_]+$/.test(t))) {
    throw new Error('allowedTools must be exact mcp__magnific__ tool names');
  }
  if (!Number.isInteger(a.maxTurns) || a.maxTurns < 1 || a.maxTurns > 20) throw new Error('maxTurns must be 1..20');
  // stream-json + --verbose: every tool_use / tool_result is visible while the launch runs (REVIEW-PIPELINE item 4).
  return [
    '-p',
    a.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    String(a.maxTurns),
    '--json-schema',
    JSON.stringify(a.schema),
    '--model',
    a.model,
    '--restricted',
    '--strict-mcp-config',
    '--mcp-config',
    a.mcpConfigPath,
    '--tools',
    '',
    '--allowedTools',
    a.allowedTools.join(','),
    '--no-session-persistence',
  ];
}

/** The launch ended without a usable answer (timeout, crash, unparsable, no structured output): the outcome is unknown. */
export class McpUnknownOutcomeError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'McpUnknownOutcomeError';
  }
}

/** The app killed the launch: the model called a tool, argument set or number of calls its step does not allow. */
export class McpViolationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'McpViolationError';
  }
}

/** What the stream showed, attached to every result and to every error a launch throws (`launchState(err)`). */
export type LaunchState = { calls: ToolCall[]; complete: boolean; violation: string | null };
export function launchState(e: unknown): LaunchState | undefined {
  return (e as { launch?: LaunchState } | null)?.launch;
}

/**
 * Checks one tool call against the launch's allowance. Returns a violation reason or null. StructuredOutput (how
 * `--json-schema` answers, verified 2026-12-12) is always allowed twice.
 */
export type LaunchGuard = (call: ToolCall, state: StreamState) => string | null;
export function withStructuredOutput(guard: LaunchGuard): LaunchGuard {
  return (call, state) => {
    if (call.name === STRUCTURED_OUTPUT_TOOL) {
      return state.calls.filter((c) => c.name === STRUCTURED_OUTPUT_TOOL).length > 2 ? 'StructuredOutput called more than twice' : null;
    }
    return guard(call, state);
  };
}

export type McpLaunch<T> = {
  purpose: string;
  prompt: string;
  schema: z.ZodType<T>;
  allowedTools: string[];
  /** Enforced by the app while the launch runs: a violation kills the process at once. */
  guard: LaunchGuard;
  /** `--max-turns` (a second, CLI-side bound). */
  maxTurns: number;
  signal?: AbortSignal;
  logDir?: string;
  /** Where this launch is recorded (llm_calls of the first step in the batch); default the constructor's onCall. */
  onCall?: (rec: LlmCallRecord) => void;
};

export type McpCliOptions = {
  env: Env;
  spawner?: Spawner;
  tmpBase?: string;
  onCall?: (rec: LlmCallRecord) => void;
};

export class McpCli {
  private readonly spawner: Spawner;
  constructor(private readonly o: McpCliOptions) {
    this.spawner = o.spawner ?? realSpawner;
  }

  set onCall(fn: ((rec: LlmCallRecord) => void) | undefined) {
    this.o.onCall = fn;
  }

  async launch<T>(l: McpLaunch<T>): Promise<{ data: T; usage: LlmUsage; launch: LaunchState }> {
    const model = this.o.env.MCP_MODEL;
    const cwd = mkdtempSync(join(this.o.tmpBase ?? tmpdir(), 'aik-mcp-'));
    // Our own controller: the step's abort (cancel) and a guard violation both kill the process.
    const kill = new AbortController();
    const onOuterAbort = () => kill.abort();
    if (l.signal?.aborted) kill.abort();
    else l.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const watcher = new StreamWatcher(withStructuredOutput(l.guard), () => kill.abort());
    let r: SpawnResult;
    try {
      const cfg = join(cwd, 'mcp.json');
      writeFileSync(cfg, JSON.stringify(MCP_CONFIG));
      const args = mcpArgs({ prompt: l.prompt, schema: jsonSchemaOf(l.schema), model, mcpConfigPath: cfg, allowedTools: l.allowedTools, maxTurns: l.maxTurns });
      r = await this.spawner(this.o.env.CLAUDE_CLI_BIN, args, {
        env: mcpEnv(this.o.env),
        cwd,
        timeoutMs: this.o.env.MCP_TIMEOUT_SEC * 1000,
        signal: kill.signal,
        onStdout: (chunk) => {
          try {
            watcher.feed(chunk);
          } catch {
            // the watcher never throws on bad input; a bug here must not crash the server
          }
        },
      });
    } finally {
      l.signal?.removeEventListener('abort', onOuterAbort);
      rmSync(cwd, { recursive: true, force: true });
    }
    if (watcher.fed === 0 && r.stdout) watcher.feed(r.stdout); // a spawner that did not stream (tests): same parser
    watcher.end();
    const state: LaunchState = { calls: watcher.state.calls, complete: watcher.state.result !== null, violation: watcher.violation };
    const fail = <E extends Error>(e: E): E => Object.assign(e, { launch: state });
    // Only the result line counts as the envelope (never "the last JSON line", which may be a tool_result).
    const env = watcher.state.result;
    const usage = usageOf(env, model, r.durationMs);
    const record = (ok: boolean, error: string | null) =>
      (l.onCall ?? this.o.onCall)?.({ purpose: l.purpose, attempt: 1, model, usage, durationMs: r.durationMs, ok, error, countsAgainstBudget: true });
    if (!r.aborted || watcher.violation) this.storeRaw(l, r);
    if (watcher.violation) {
      record(false, shortError('violation', watcher.violation));
      throw fail(new McpViolationError(`claude -p (${l.purpose}) was stopped by the app: ${watcher.violation}.`));
    }
    if (r.aborted) {
      record(false, 'aborted');
      throw fail(new StepInterruptedError('The Magnific call was stopped.'));
    }
    if (r.spawnError) {
      record(false, shortError('spawn', r.spawnError));
      throw fail(new NeedsHumanError('unknown', `The claude binary could not be started (${r.spawnError}).`));
    }
    if (r.timedOut) {
      record(false, 'timeout');
      throw fail(new McpUnknownOutcomeError(`claude -p (${l.purpose}) timed out after ${this.o.env.MCP_TIMEOUT_SEC} s.`));
    }
    const resultText = typeof env?.result === 'string' ? env.result : '';
    const failed = !env || env.is_error === true || r.code !== 0;
    const missing = !failed && (env!.structured_output === undefined || env!.structured_output === null);
    if (failed || missing) {
      // Only the CLI's own texts are classified (result/stderr), never a model-written `reason` field.
      // Re-check 2 finding E: without a result line the launch is classified from the CLI's last structured error event
      // and stderr only, never from a regex over the whole stdout (a "401"/"429" in a tool_result or a stray line must not
      // decide login or rate limit).
      const last = env ? null : watcher.lastError;
      const status = typeof env?.api_error_status === 'number' ? env.api_error_status : last?.status;
      const kind = classifyFailure(status, resultText, last?.text, r.stderr);
      const detail = (resultText || last?.text || r.stderr || r.stdout.slice(-300) || `exit code ${r.code}`).trim().slice(0, 300);
      if (kind === 'rate_limit') {
        record(false, shortError('rate_limit', detail));
        throw fail(new RateLimitError(`Claude usage limit: ${detail}`));
      }
      if (kind === 'login') {
        record(false, shortError('login', detail));
        throw fail(new NeedsHumanError('login', `Claude login needed: ${detail}`));
      }
      record(false, shortError(missing ? 'no_structured_output' : env ? `exit_${r.code}` : 'unparsable', detail));
      throw fail(new McpUnknownOutcomeError(`claude -p (${l.purpose}) gave no usable answer: ${detail}`));
    }
    const parsed = l.schema.safeParse(env!.structured_output);
    if (!parsed.success) {
      record(false, shortError('schema', parsed.error.issues.slice(0, 3).map((i) => i.message).join('; ')));
      throw fail(new McpUnknownOutcomeError(`claude -p (${l.purpose}) answered in the wrong shape.`));
    }
    record(true, null);
    return { data: parsed.data, usage, launch: state };
  }

  private storeRaw(l: { purpose: string; logDir?: string }, r: SpawnResult): void {
    if (!l.logDir) return;
    try {
      const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${l.purpose.replace(/[^a-z0-9.+-]/gi, '_')}.json`;
      writeFileAtomic(
        join(l.logDir, name),
        JSON.stringify({ purpose: l.purpose, exitCode: r.code, timedOut: !!r.timedOut, durationMs: r.durationMs, stdout: r.stdout, stderr: r.stderr }, null, 2),
      );
    } catch {
      // evidence only
    }
  }
}
