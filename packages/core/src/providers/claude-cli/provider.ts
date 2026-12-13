import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../../env';
import { claudeEnv, interpretClaudeAuth } from '../../health/checks';
import { writeFileAtomic } from '../../runner/files';
import { jsonSchemaOf } from '../../screenplay/llm';
import { repairPrompt } from '../../screenplay/prompts';
import {
  NeedsHumanError,
  PermanentStepError,
  RateLimitError,
  StepInterruptedError,
  type LlmCallRecord,
  type LLMProvider,
  type LlmRequest,
  type LlmUsage,
} from '../types';
import { classifyFailure, shortError } from './errors';
import { realSpawner, type SpawnResult, type Spawner } from './spawner';

export const CLAUDE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_INVOCATIONS = 3;

/** The running call was aborted (cancel, delete, runner stop). Not a failure of the step. */
export class LlmAbortedError extends StepInterruptedError {
  constructor() {
    super('The Claude call was stopped.');
    this.name = 'LlmAbortedError';
  }
}

/**
 * The exact argument list of PLAN section 7 (verified flag set; add no flags). The prompt follows `-p` directly:
 * `--tools` is variadic, so it must be followed by another flag, never by the prompt.
 */
export function claudeArgs(a: { prompt: string; system: string; schema: Record<string, unknown>; model: string }): string[] {
  if (a.prompt.startsWith('-')) throw new Error('a prompt must not start with "-"');
  return [
    '-p',
    a.prompt,
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(a.schema),
    '--safe-mode',
    '--strict-mcp-config',
    '--tools',
    '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt',
    a.system,
    '--model',
    a.model,
  ];
}

type Envelope = {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  api_error_status?: number | null;
  usage?: Record<string, unknown>;
};

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Tolerant usage parse (field names from the verified envelope; any missing field stays undefined). */
export function usageOf(env: Envelope | null, model: string, durationMs: number): LlmUsage {
  const u = env?.usage ?? {};
  return {
    inputTokens: num(u.input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    outputTokens: num(u.output_tokens),
    durationMs,
    model,
  };
}

const isObj = (v: unknown): v is Envelope => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The result envelope: the whole stdout as one JSON object (verified form), else the `type: "result"` element of a
 * JSON array, else the last line that parses as a JSON object (tolerates warnings printed before it).
 */
export function parseEnvelope(stdout: string): Envelope | null {
  const text = stdout.trim();
  try {
    const v = JSON.parse(text) as unknown;
    if (isObj(v)) return v;
    if (Array.isArray(v)) {
      const r = [...v].reverse().find((x) => isObj(x) && x.type === 'result');
      return isObj(r) ? r : null;
    }
  } catch {
    // fall through to line-wise parsing
  }
  for (const line of text.split('\n').reverse()) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (isObj(v)) return v;
    } catch {
      // not this line
    }
  }
  return null;
}

export type ClaudeCliOptions = {
  env: Env;
  spawner?: Spawner;
  /** Base for the empty per-call working directories (default: the OS temp dir). */
  tmpBase?: string;
};

export class ClaudeCliLLMProvider implements LLMProvider {
  readonly id = 'claude-cli';
  readonly normalises = true;
  private readonly spawner: Spawner;

  constructor(private readonly opts: ClaudeCliOptions) {
    this.spawner = opts.spawner ?? realSpawner;
  }

  private get bin(): string {
    return this.opts.env.CLAUDE_CLI_BIN;
  }

  private async run(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<SpawnResult> {
    // cwd = a fresh empty directory, so the CLI finds no project files.
    const cwd = mkdtempSync(join(this.opts.tmpBase ?? tmpdir(), 'aik-claude-'));
    try {
      return await this.spawner(this.bin, args, { env: claudeEnv(this.opts.env), cwd, timeoutMs, signal });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** `claude auth status --json` costs no tokens. Logged out -> pause before spending anything. */
  async checkLogin(signal?: AbortSignal): Promise<void> {
    const r = await this.run(['auth', 'status', '--json'], 15_000, signal);
    if (r.aborted) throw new LlmAbortedError();
    if (r.spawnError) throw new NeedsHumanError('unknown', `The claude binary could not be started (${r.spawnError}).`);
    const check = interpretClaudeAuth({ code: r.code, stdout: r.stdout, stderr: r.stderr, ...(r.timedOut ? { error: 'timeout' } : {}) });
    if (check.status === 'fail') throw new NeedsHumanError('login', `Claude login: ${check.detail}`);
  }

  async generateJson<T>(req: LlmRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    const model = req.model ?? this.opts.env.LLM_MODEL;
    const schema = jsonSchemaOf(req.schema);
    const max = req.maxInvocations ?? DEFAULT_MAX_INVOCATIONS;
    let prompt = req.prompt;
    let lastErrors: string[] = [];
    for (let attempt = 1; attempt <= max; attempt++) {
      if (req.signal?.aborted) throw new LlmAbortedError();
      const args = claudeArgs({ prompt, system: req.system, schema, model });
      req.beforeLaunch?.(attempt); // persisted before the process starts (REVIEW-PHASE2 finding 2)
      const r = await this.run(args, req.timeoutMs ?? CLAUDE_TIMEOUT_MS, req.signal);
      const env = parseEnvelope(r.stdout);
      const usage = usageOf(env, model, r.durationMs);
      if (!r.aborted) this.storeRaw(req, attempt, r); // after cancel + delete it must not recreate the folder
      const record = (ok: boolean, error: string | null, counts = true) =>
        req.onCall?.({ purpose: req.purpose, attempt, model, usage, durationMs: r.durationMs, ok, error, countsAgainstBudget: counts } satisfies LlmCallRecord);

      if (r.aborted) {
        record(false, 'aborted', false);
        throw new LlmAbortedError();
      }
      if (r.spawnError) {
        record(false, shortError('spawn', r.spawnError), false);
        throw new NeedsHumanError('unknown', `The claude binary could not be started (${r.spawnError}).`);
      }
      if (r.timedOut) {
        record(false, 'timeout');
        throw new Error(`claude -p timed out after ${Math.round((req.timeoutMs ?? CLAUDE_TIMEOUT_MS) / 1000)} s (${req.purpose}).`);
      }
      const resultText = typeof env?.result === 'string' ? env.result : '';
      if (!env || env.is_error === true || r.code !== 0) {
        const status = num(env?.api_error_status);
        const kind = classifyFailure(status, resultText, env ? '' : r.stdout, r.stderr);
        const detail = (resultText || r.stderr || r.stdout || `exit code ${r.code}`).trim();
        if (kind === 'rate_limit') {
          record(false, shortError('rate_limit', detail), false);
          throw new RateLimitError(`Claude usage limit: ${detail.slice(0, 300)}`);
        }
        if (kind === 'login') {
          record(false, shortError('login', detail), false);
          throw new NeedsHumanError('login', `Claude login needed: ${detail.slice(0, 300)}`);
        }
        const code = !env ? 'unparsable' : status ? `http_${status}` : `exit_${r.code}`;
        record(false, shortError(code, detail));
        throw new Error(`claude -p failed (${code}) for ${req.purpose}: ${detail.slice(0, 300)}`);
      }
      if (env.structured_output === undefined || env.structured_output === null) {
        // REVIEW-PHASE2 finding 4: a limit or login message can arrive with exit 0 and no error flag. Classify the
        // text first, so it pauses (no budget used) instead of failing the episode as "declined".
        const kind = classifyFailure(undefined, resultText);
        if (kind === 'rate_limit') {
          record(false, shortError('rate_limit', resultText), false);
          throw new RateLimitError(`Claude usage limit: ${resultText.slice(0, 300)}`);
        }
        if (kind === 'login') {
          record(false, shortError('login', resultText), false);
          throw new NeedsHumanError('login', `Claude login needed: ${resultText.slice(0, 300)}`);
        }
        // The model answered without the structured result: treated as a refusal (no retry).
        record(false, shortError('declined', resultText || 'no structured_output'));
        throw new PermanentStepError(`Claude declined to write this (${req.purpose}). ${resultText.slice(0, 300)}`.trim(), 'declined');
      }
      const parsed = req.schema.safeParse(env.structured_output);
      if (!parsed.success) {
        lastErrors = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
        record(false, shortError('schema', lastErrors.join('; ')));
        prompt = repairPrompt(req.prompt, lastErrors);
        continue;
      }
      const ruleErrors = req.validate?.(parsed.data) ?? [];
      if (ruleErrors.length > 0) {
        lastErrors = ruleErrors;
        record(false, shortError('rules', ruleErrors.join('; ')));
        prompt = repairPrompt(req.prompt, ruleErrors);
        continue;
      }
      record(true, null);
      return { data: parsed.data, usage };
    }
    throw new PermanentStepError(
      `The ${req.purpose} answer still broke the rules after ${max} call(s): ${lastErrors.slice(0, 8).join('; ') || 'no valid answer'}`,
      'screenplay_invalid',
    );
  }

  /** Raw result envelope (stdout, stderr, exit code) for the evidence folder. Never the prompt. */
  private storeRaw(req: { purpose: string; logDir?: string }, attempt: number, r: SpawnResult): void {
    if (!req.logDir) return;
    try {
      const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${req.purpose}-${attempt}.json`;
      writeFileAtomic(
        join(req.logDir, name),
        JSON.stringify(
          { purpose: req.purpose, attempt, exitCode: r.code, timedOut: !!r.timedOut, aborted: !!r.aborted, spawnError: r.spawnError ?? null, durationMs: r.durationMs, stdout: r.stdout, stderr: r.stderr },
          null,
          2,
        ),
      );
    } catch {
      // evidence only; never fail the call because of it
    }
  }
}
