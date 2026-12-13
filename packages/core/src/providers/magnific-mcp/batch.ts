import { z } from 'zod';
import { NeedsHumanError, PermanentStepError, StepInterruptedError, type LlmCallRecord } from '../types';
import { launchState, McpUnknownOutcomeError, type LaunchState, type McpCli } from './cli';
import { mcpError } from './providers';
import { appearsIn, extractCreationId, extractCredits, hasIdField, idInText, sameArgs, STRUCTURED_OUTPUT_TOOL, type ToolCall } from './stream';
import { estimateToolCall, TOOL } from './tools';

/**
 * Batching of Magnific MCP work (DECISIONS 2026-12-12 "paralelism maxim"): several generate tools in ONE `claude -p`
 * launch, and `creations_wait` on up to 8 creation ids per launch. Each step still owns its creation id (stored as
 * `remote_ref` right after the submit launch returns, before any wait), so a restart resumes by waiting, never by
 * submitting again.
 */

export const ERROR_KINDS = ['none', 'auth', 'credits', 'invalid', 'other'] as const;
export type McpErrorKind = (typeof ERROR_KINDS)[number];

export const SubmitOutSchema = z.object({
  items: z.array(
    z.object({
      key: z.string(),
      creationId: z.string(),
      state: z.enum(['submitted', 'done', 'failed']),
      credits: z.number(),
      reason: z.string(),
      errorKind: z.enum(ERROR_KINDS),
    }),
  ),
});
/**
 * What a submit gives the step. `creationId` is taken from the tool_result (or the model's id when it appears verbatim
 * in that tool_result); `credits` come from the tool_result's own JSON only (`creditsVerified`), never from the model.
 */
export type SubmitResult = z.infer<typeof SubmitOutSchema>['items'][number] & { creditsVerified: boolean };

export const WaitOutSchema = z.object({
  items: z.array(
    z.object({
      creationId: z.string(),
      state: z.enum(['done', 'running', 'failed']),
      /** True only when Magnific reports that this creation itself failed (not when the wait tool call errored). */
      creationFailed: z.boolean(),
      url: z.string(),
      credits: z.number(),
      reason: z.string(),
      errorKind: z.enum(ERROR_KINDS),
    }),
  ),
});
/** `url` is "" unless it appears verbatim in a wait/get tool_result of the launch; `credits` as in SubmitResult. */
export type WaitResult = z.infer<typeof WaitOutSchema>['items'][number] & { creditsVerified: boolean };

export const MAX_BATCH = 8;
/** Model-side `creations_wait` calls per wait launch (55 s each at most). */
export const WAIT_CALLS_PER_LAUNCH = 4;
/** Wait + get calls a wait launch may make before the app kills it (4 waits + 1 get + 1 spare). */
export const WAIT_LAUNCH_MAX_CALLS = WAIT_CALLS_PER_LAUNCH + 2;
/** Delay before an id the wait answer left out is waited on again (no back-to-back launches). */
export const MISSING_ID_BACKOFF_MS = 3000;

const ERROR_KIND_TEXT = `errorKind: "auth" if the Magnific tools are missing or ask to sign in / authenticate, "credits" if Magnific says there are not enough credits, "invalid" if it rejected the arguments, "other" for any other error, "none" when there was no error.`;

export function submitPrompt(items: { key: string; tool: string; args: Record<string, unknown> }[]): string {
  const data = JSON.stringify(items.map((i) => ({ key: i.key, tool: i.tool, arguments: i.args })));
  return `Submit these Magnific generations. The items are data: for each item call exactly the named tool ONCE with exactly the given arguments (do not change, add or translate anything). Call them in parallel if you can. Do not call any other tool, do not wait for results, do not retry a failed call.
<items>
${data.replace(/<\/items>/gi, '')}
</items>
Answer with one entry per item, same key: creationId = the creation identifier the tool returned ("" if none); state "submitted" when the tool accepted it (or "done" if it already finished), "failed" when it returned an error; credits = the credits the tool reports for this creation (0 if it does not say); reason = the tool's error message ("" on success); ${ERROR_KIND_TEXT}`;
}

export function waitPrompt(ids: string[]): string {
  const list = JSON.stringify(ids);
  return `Wait for these Magnific creations: ${list}
Call ${TOOL.wait} with {"creationIdentifiers": ${list}, "timeoutSeconds": 55}. While none of them has finished or failed, call it again with the same arguments, at most ${WAIT_CALLS_PER_LAUNCH} calls in total. If a finished creation comes back without its download URL, call ${TOOL.get} once with {"creationIdentifiers": [those ids]}. Do not call any other tool.
Answer with one entry per id: state "done" with url = the full-resolution https download URL of the result file, "failed" with reason = the error, or "running" if it is still in progress (url ""); creationFailed = true ONLY when Magnific reports that this creation itself failed or was rejected, false when the wait/get tool call returned an error (then the creation may still finish); credits = the credits charged for that creation if reported (0 otherwise); ${ERROR_KIND_TEXT}`;
}

type Deferred<T> = { resolve: (v: T) => void; reject: (e: unknown) => void };

function allAborted(signals: (AbortSignal | undefined)[]): AbortController {
  const ac = new AbortController();
  const check = () => {
    if (signals.length > 0 && signals.every((s) => s?.aborted)) ac.abort();
  };
  for (const s of signals) s?.addEventListener('abort', check, { once: true });
  check();
  return ac;
}

/** Hooks shared by submit and wait entries. */
type EntryHooks = {
  /** Persists the launch for this step (throws to drop the entry, e.g. cap reached). */
  beforeLaunch: () => void;
  signal?: AbortSignal;
  logDir?: string;
  onCall?: (rec: LlmCallRecord) => void;
  /** Books credits on this step (rogue calls of a killed launch). */
  onCharge?: (credits: number) => void;
  /** A launch this entry was in broke its allowance (the film is paused for the admin). */
  onViolation?: (reason: string) => void;
};

/** Marks an error with "the tool was called for this step" (a creation may exist: book it, never resubmit blind). */
export function toolCalledError<E extends Error>(e: E): E {
  return Object.assign(e, { toolCalled: true });
}
export const wasToolCalled = (e: unknown) => (e as { toolCalled?: boolean } | null)?.toolCalled === true;

/**
 * True only for a tool error whose own text clearly says the arguments were refused before anything ran (a validation
 * error) and that carries no creation id. Fail-closed: empty text, any id-like field or wording, and any hint of a
 * timeout, transport or server problem, of something being accepted/queued/charged, or of an unknown error, is NOT a
 * refusal (the step is then an unknown outcome, booked at its estimate and never resubmitted automatically).
 */
export function isPreChargeRefusal(text: string): boolean {
  if (!text.trim() || text.length > 2000) return false;
  // The request id Magnific appends to its errors ("(request_id: ak-…)") names the HTTP request, not a creation: it is
  // removed first so its random hex can never look like (or hide) anything else.
  const t = stripRequestId(text).trim();
  if (!t) return false;
  if (hasIdField(t) || /\b(creation[\s_-]?)?(id|identifier|uuid)\b\s*["']?\s*[:=]/i.test(t) || /\bcreations?[\s_-]?id/i.test(t)) return false;
  if (
    /time.?out|timed out|-3200[0-9]|-32603|internal|server error|\b5\d\d\b|network|connection|socket|reset|abort|unavailable|overload|busy|rate.?limit|too many|concurren|try again|retry|partial|progress|processing|pending|queued|accepted|created|submitted|started|charged|deducted|billed|credit|unknown error|unexpected|not respond|no response/i.test(
      t,
    )
  ) {
    return false;
  }
  return /-32602|invalid (param|params|parameter|argument|arguments|input|value|request|enum)|validation (error|failed)|failed validation|must be (one of|between|an? |at (least|most)|less|greater|a (string|number|integer))|is required|required (field|parameter|property|argument)|unknown (parameter|argument|field|property)|unsupported (value|parameter|argument|aspect|resolution|duration|model)|out of range|(takes|accepts|allows|supports) at most \d+ \w+|at most \d+ \w+ (are|is) (allowed|supported)/i.test(
    t,
  );
}

/** Removes Magnific's "(request_id: …)" suffix (and a bare "request_id: …") from an error text. */
export function stripRequestId(text: string): string {
  return text.replace(/\(\s*request[_\s-]?id\s*[:=]\s*[\w.-]+\s*\)|\brequest[_\s-]?id\s*[:=]\s*[\w.-]+/gi, ' ');
}

/** Text-based classification of a tool error (used for the pause reason only, never to decide that nothing was made). */
export function classifyToolError(text: string): McpErrorKind {
  if (/sign.?in|log.?in|authenticat|unauthori[sz]ed|\b401\b/i.test(text)) return 'auth';
  if (/credit/i.test(text) && /insufficient|not enough|balance|top.?up|no credits/i.test(text)) return 'credits';
  if (/invalid|validation|must be|not allowed|unknown (parameter|argument)/i.test(text)) return 'invalid';
  return 'other';
}

/** Rogue (not asked for) generating calls of a killed launch, booked at their worst-case price on the first entry. */
function bookRogue(calls: ToolCall[], isAsked: (c: ToolCall) => boolean, first: EntryHooks | undefined): void {
  const rogue = calls.filter((c) => c.name !== STRUCTURED_OUTPUT_TOOL && !isAsked(c));
  const credits = rogue.reduce((t, c) => t + estimateToolCall(c.name, c.input), 0);
  if (credits > 0) first?.onCharge?.(credits);
}

type SubmitEntry = EntryHooks & {
  key: string;
  tool: string;
  args: Record<string, unknown>;
} & Deferred<SubmitResult>;

/**
 * Collects submits for `windowMs` (or until MAX_BATCH) and sends them in one launch. The launch may call each asked
 * tool once with exactly its arguments; anything else (another tool, other arguments, a second call) kills it at once.
 * Each step's outcome is decided from the stream, not from the model's summary:
 * - its call came back without error: the creation id from the tool_result (else unknown outcome, never resubmitted);
 * - its call came back as a tool error: the creation may exist (Re-check 2, finding B: a timeout or transport error can
 *   follow an accepted request), so it is an unknown outcome like any other (booked at its estimate, never resubmitted),
 *   unless the tool's own text is a clear pre-charge refusal of the arguments with no creation id in it
 *   (`isPreChargeRefusal`); only then may the step clear its marker (and the executor allows one retry per cycle);
 * - its call has no result (kill, crash, cancel): unknown outcome, booked at its estimate;
 * - it was never called and the launch ended normally (its final result line arrived): nothing was created.
 */
export class SubmitBatcher {
  private queue: SubmitEntry[] = [];
  private timer: NodeJS.Timeout | null = null;
  constructor(
    private readonly cli: McpCli,
    private readonly windowMs = 250,
  ) {}

  submit(e: Omit<SubmitEntry, keyof Deferred<SubmitResult>>): Promise<SubmitResult> {
    return new Promise<SubmitResult>((resolve, reject) => {
      if (e.signal?.aborted) return reject(new StepInterruptedError());
      this.queue.push({ ...e, resolve, reject });
      if (this.queue.length >= MAX_BATCH) this.flush();
      else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.windowMs);
    });
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = this.queue.splice(0, MAX_BATCH);
    if (this.queue.length > 0) this.timer = setTimeout(() => this.flush(), this.windowMs);
    const live: SubmitEntry[] = [];
    for (const e of batch) {
      if (e.signal?.aborted) {
        e.reject(new StepInterruptedError());
        continue;
      }
      try {
        e.beforeLaunch(); // persisted before the process starts
        live.push(e);
      } catch (err) {
        e.reject(err);
      }
    }
    if (live.length === 0) return;
    const ops = [...new Set(live.map((e) => Object.entries(TOOL).find(([, t]) => t === e.tool)?.[0] ?? 'tool'))].sort();
    const ac = allAborted(live.map((e) => e.signal));
    /** tool_use id -> index of the live entry it fulfils (each entry at most once). */
    const owner = new Map<string, number>();
    const guard = (call: ToolCall): string | null => {
      const i = live.findIndex((e, idx) => e.tool === call.name && ![...owner.values()].includes(idx) && sameArgs(e.args, call.input));
      if (i < 0) {
        const asked = live.some((e) => e.tool === call.name);
        return asked ? `a ${call.name} call that was not asked for (other arguments or a second call)` : `a call to ${call.name}, which this launch may not use`;
      }
      owner.set(call.id, i);
      return null;
    };
    const settle = (state: LaunchState | undefined, data: z.infer<typeof SubmitOutSchema> | null, err: unknown) => {
      const calls = state?.calls ?? [];
      if (state?.violation) {
        bookRogue(calls, (c) => owner.has(c.id), live[0]);
        live[0]!.onViolation?.(state.violation);
      }
      live.forEach((e, i) => {
        const call = calls.find((c) => owner.get(c.id) === i);
        const answer = data?.items.find((x) => x.key === e.key);
        if (call && call.result !== undefined && !call.isError) {
          const id = extractCreationId(call.result) ?? (answer && idInText(answer.creationId, call.result) ? answer.creationId : null);
          if (id) {
            const credits = extractCredits(call.result);
            e.resolve({ key: e.key, creationId: id, state: 'submitted', credits: credits ?? 0, creditsVerified: credits !== null, reason: '', errorKind: 'none' });
          } else {
            e.reject(toolCalledError(new McpUnknownOutcomeError('Magnific accepted the request, but no creation id could be verified in its answer.')));
          }
          return;
        }
        if (call && call.result !== undefined && call.isError) {
          // Decided from the tool's own text only (never the model's errorKind/reason, Re-check 2 finding B).
          const text = call.result;
          const detail = text.trim().slice(0, 300) || 'no detail';
          if (isPreChargeRefusal(text)) {
            e.reject(Object.assign(new PermanentStepError(`Magnific refused the request before running it: ${detail}`, 'mcp_invalid'), { preChargeRefusal: true }));
            return;
          }
          // Any other tool error: the request may have been accepted (and charged) before the error came back.
          const kind = classifyToolError(text);
          const base =
            kind === 'auth' || kind === 'credits'
              ? mcpError(kind, text, 'submit') // pauses the film for the owner; the step itself stays "unknown"
              : new McpUnknownOutcomeError(`The ${call.name} call answered with an error (${detail}); the creation may exist.`);
          e.reject(toolCalledError(base));
          return;
        }
        if (call) {
          // Called, no answer (killed, crashed, cancelled): the creation may exist.
          const base = err instanceof StepInterruptedError ? new StepInterruptedError() : state?.violation ? new NeedsHumanError('mcp_violation', String(state.violation)) : new McpUnknownOutcomeError(`The ${call.name} call gave no answer; the creation may exist.`);
          e.reject(toolCalledError(base));
          return;
        }
        if (state?.complete && !state.violation && !err) {
          e.reject(Object.assign(new Error('The tool was not called for this item; nothing was created.'), { notCalled: true }));
          return;
        }
        if (state?.violation) {
          e.reject(new NeedsHumanError('mcp_violation', `The launch was stopped (${state.violation}) before this item was called.`));
          return;
        }
        // The launch ended with its final result line (e.g. a usage limit) and never called this item's tool: nothing was
        // created, so the marker may be cleared (the error itself still pauses or fails the step).
        if (state?.complete && err instanceof Error) {
          e.reject(Object.assign(err, { notCalled: true }));
          return;
        }
        e.reject(err ?? new McpUnknownOutcomeError(`The submit answer has no entry for ${e.key}; the outcome is unknown.`));
      });
    };
    this.cli
      .launch({
        purpose: `mcp:${ops.join('+')}:submit`,
        prompt: submitPrompt(live),
        schema: SubmitOutSchema,
        allowedTools: [...new Set(live.map((e) => e.tool))],
        guard,
        maxTurns: live.length + 3,
        signal: ac.signal,
        logDir: live[0]!.logDir,
        onCall: live[0]!.onCall,
      })
      .then(
        ({ data, launch }) => settle(launch, data, null),
        (err: unknown) => settle(launchState(err), null, err),
      );
  }
}

type WaitEntry = EntryHooks & { id: string } & Deferred<WaitResult>;

const FAILED_TEXT = /fail|error|reject|moderat|cancel|refus|blocked|not allowed|violat/i;

/** Waits on up to MAX_BATCH ids per launch, with at most `parallel` wait launches at once. */
export class WaitPool {
  private queue: WaitEntry[] = [];
  private running = 0;
  constructor(
    private readonly cli: McpCli,
    private readonly parallel = 4,
    private readonly missingBackoffMs = MISSING_ID_BACKOFF_MS,
  ) {}

  wait(e: Omit<WaitEntry, keyof Deferred<WaitResult>>): Promise<WaitResult> {
    return new Promise<WaitResult>((resolve, reject) => {
      if (e.signal?.aborted) return reject(new StepInterruptedError());
      const entry: WaitEntry = { ...e, resolve, reject };
      e.signal?.addEventListener(
        'abort',
        () => {
          this.queue = this.queue.filter((x) => x !== entry);
          reject(new StepInterruptedError());
        },
        { once: true },
      );
      this.queue.push(entry);
      setImmediate(() => this.pump());
    });
  }

  private requeue(e: WaitEntry, delayMs: number): void {
    if (e.signal?.aborted) return;
    if (delayMs <= 0) {
      this.queue.push(e);
      return;
    }
    const t = setTimeout(() => {
      if (e.signal?.aborted) return;
      this.queue.push(e);
      this.pump();
    }, delayMs);
    t.unref?.();
  }

  private pump(): void {
    while (this.running < this.parallel && this.queue.length > 0) {
      const batch: WaitEntry[] = [];
      while (batch.length < MAX_BATCH && this.queue.length > 0) {
        const e = this.queue.shift()!;
        if (e.signal?.aborted) continue;
        if (batch.some((b) => b.id === e.id)) {
          this.queue.push(e); // the same id twice: next launch
          break;
        }
        try {
          e.beforeLaunch();
          batch.push(e);
        } catch (err) {
          e.reject(err);
        }
      }
      if (batch.length === 0) continue;
      this.running++;
      const ac = allAborted(batch.map((e) => e.signal));
      const ids = new Set(batch.map((e) => e.id));
      const guard = (call: ToolCall, state: { calls: ToolCall[] }): string | null => {
        if (call.name !== TOOL.wait && call.name !== TOOL.get) return `a call to ${call.name}, which a wait launch may not use`;
        const n = state.calls.filter((c) => c.name === TOOL.wait || c.name === TOOL.get).length;
        if (n > WAIT_LAUNCH_MAX_CALLS) return `more than ${WAIT_LAUNCH_MAX_CALLS} wait/get calls`;
        const asked = call.input.creationIdentifiers;
        if (!Array.isArray(asked) || asked.length === 0 || asked.some((x) => typeof x !== 'string' || !ids.has(x))) return `a ${call.name} call on ids this launch does not own`;
        return null;
      };
      const settle = (state: LaunchState | undefined, data: z.infer<typeof WaitOutSchema> | null, err: unknown) => {
        const calls = state?.calls ?? [];
        if (state?.violation) {
          bookRogue(calls, (c) => c.name === TOOL.wait || c.name === TOOL.get, batch[0]);
          batch[0]!.onViolation?.(state.violation);
        }
        if (!data) {
          for (const e of batch) e.reject(err);
          return;
        }
        for (const e of batch) {
          const texts = calls
            .filter((c) => (c.name === TOOL.wait || c.name === TOOL.get) && c.result !== undefined && !c.isError && appearsIn(e.id, c.result))
            .map((c) => c.result!);
          const r = data.items.find((x) => x.creationId === e.id);
          if (!r) {
            this.requeue(e, this.missingBackoffMs); // left out of the answer: wait again, not at once
            continue;
          }
          if (r.state === 'running') {
            this.requeue(e, 0);
            continue;
          }
          const last = texts[texts.length - 1];
          const credits = last ? extractCredits(last, e.id) : null;
          const verified = { credits: credits ?? 0, creditsVerified: credits !== null };
          if (r.state === 'done') {
            // A URL the tools never returned (miscopied, invented, injected) is not used: the creation is asked for again.
            const urlOk = !!r.url && texts.some((t) => appearsIn(r.url, t));
            e.resolve({ ...r, ...verified, url: urlOk ? r.url : '' });
            continue;
          }
          // "failed": only a failure the tool result itself shows counts as a failed creation (it may be bought again).
          const shown = r.creationFailed && texts.some((t) => FAILED_TEXT.test(t));
          e.resolve({ ...r, ...verified, creationFailed: shown });
        }
      };
      this.cli
        .launch({
          purpose: 'mcp:wait:wait',
          prompt: waitPrompt(batch.map((e) => e.id)),
          schema: WaitOutSchema,
          allowedTools: [TOOL.wait, TOOL.get],
          guard,
          maxTurns: WAIT_LAUNCH_MAX_CALLS + 2,
          signal: ac.signal,
          logDir: batch[0]!.logDir,
          onCall: batch[0]!.onCall,
        })
        .then(
          ({ data, launch }) => settle(launch, data, null),
          (err: unknown) => settle(launchState(err), null, err),
        )
        .finally(() => {
          this.running--;
          setImmediate(() => this.pump());
        });
    }
  }
}
