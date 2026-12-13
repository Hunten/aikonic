/**
 * Reading what a `claude -p --output-format stream-json --verbose` launch really did (REVIEW-PIPELINE item 4): every
 * `tool_use` the model issued and every `tool_result` the tool returned, line by line while the process runs, so the
 * app can kill a launch that calls more or other tools than its step allows, and can take creation ids and prices
 * from the tool results instead of trusting the model's own JSON.
 *
 * Verified on 2026-12-12 with CLI 2.1.346 (a launch with no MCP server, nothing paid): one JSON object per line;
 * `{"type":"assistant","message":{"content":[{"type":"tool_use","id","name","input"}]}}`, then
 * `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content"}]}}`, last
 * `{"type":"result",...,"structured_output":{...}}`; `--json-schema` shows up as a `StructuredOutput` tool_use.
 * [unverified]: the exact text of a Magnific tool_result (field names of creation id, price, URL) and whether a
 * tool_use line is always written before the tool starts. The extractors below are therefore tolerant, and an id or URL
 * the model reports is accepted only when it appears verbatim in the matching tool_result.
 */

export const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

/** A creation id we accept anywhere (stored as remote_ref, re-embedded in later prompts). */
export const CREATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export type ToolCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Text of the tool_result (all text blocks joined); undefined while no result came back. */
  result?: string;
  isError?: boolean;
};

export type StreamState = {
  calls: ToolCall[];
  /** The final `type: "result"` object (null when the process ended without it: crash, kill, timeout). */
  result: Record<string, unknown> | null;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Text of a tool_result `content` (a string, or an array of `{type:"text", text}` blocks). */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : isObj(b) ? JSON.stringify(b) : String(b)))
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/**
 * Incremental line parser. `onToolUse` runs synchronously for every tool_use as soon as its line arrives (before the
 * process ends) and may return a violation reason; the first violation is kept and `onViolation` fires once.
 */
export class StreamWatcher {
  readonly state: StreamState = { calls: [], result: null };
  violation: string | null = null;
  /**
   * The last structured error event of the CLI itself (a top-level `error` / `api_error_status`, or a `system` event whose
   * subtype names an error or a retry), never text from a tool_result or the model. Used to classify a launch that
   * ended without its result line (Re-check 2 finding E).
   */
  lastError: { status?: number; text: string } | null = null;
  /** Characters fed so far (0 = the spawner never streamed: the caller may feed the whole stdout at the end). */
  fed = 0;
  private buf = '';

  constructor(
    private readonly onToolUse: (call: ToolCall, state: StreamState) => string | null,
    private readonly onViolation: (reason: string) => void,
  ) {}

  feed(chunk: string): void {
    this.fed += chunk.length;
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line);
    }
  }

  /** Process the rest after the process ended (a last line without newline). */
  end(): void {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = '';
  }

  private line(raw: string): void {
    const l = raw.trim();
    if (!l.startsWith('{')) return;
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      return;
    }
    if (!isObj(v)) return;
    if (v.type === 'result') {
      this.state.result = v;
      return;
    }
    if (v.type === 'rate_limit_event') {
      // Seen in the real stream (CLI 2.1.346) with rate_limit_info.status "allowed"; "rejected" taken as the limit [inferred].
      const info = isObj(v.rate_limit_info) ? v.rate_limit_info : null;
      if (info?.status === 'rejected') this.lastError = { status: 429, text: `usage limit (${String(info.rateLimitType ?? 'unknown window')})` };
      return;
    }
    if (v.type !== 'assistant' && v.type !== 'user') {
      const sub = typeof v.subtype === 'string' ? v.subtype : '';
      const statusOf = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) ? x : undefined);
      const err = v.error;
      const errObj = isObj(err) ? err : null;
      const status = statusOf(v.api_error_status) ?? statusOf(v.error_status) ?? statusOf(errObj?.status) ?? statusOf(v.status);
      if (err !== undefined || v.api_error_status !== undefined || (v.type === 'system' && /error|retry/i.test(sub))) {
        const text = typeof err === 'string' ? err : errObj ? String(errObj.message ?? errObj.type ?? JSON.stringify(errObj)) : sub;
        this.lastError = { status, text: text.slice(0, 500) };
      }
    }
    const content = isObj(v.message) && Array.isArray(v.message.content) ? v.message.content : [];
    if (v.type === 'assistant') {
      for (const b of content) {
        if (!isObj(b) || b.type !== 'tool_use') continue;
        const call: ToolCall = { id: String(b.id ?? ''), name: String(b.name ?? ''), input: isObj(b.input) ? b.input : {} };
        this.state.calls.push(call);
        if (this.violation) continue;
        const bad = this.onToolUse(call, this.state);
        if (bad) {
          this.violation = bad;
          this.onViolation(bad);
        }
      }
    } else if (v.type === 'user') {
      for (const b of content) {
        if (!isObj(b) || b.type !== 'tool_result') continue;
        const call = this.state.calls.find((c) => c.id === b.tool_use_id);
        if (!call) continue;
        call.result = toolResultText(b.content);
        call.isError = b.is_error === true;
      }
    }
  }
}

/** Order-insensitive deep equality for JSON values (tool inputs vs the arguments we asked for). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameJson(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => sameJson(a[k], b[k]));
  }
  return false;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every object inside a JSON value (depth-first). */
function* objects(v: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (depth > 8) return;
  if (Array.isArray(v)) for (const x of v) yield* objects(x, depth + 1);
  else if (isObj(v)) {
    yield v;
    for (const x of Object.values(v)) yield* objects(x, depth + 1);
  }
}

const ID_KEYS = ['creationIdentifier', 'creation_identifier', 'creationId', 'creation_id', 'identifier', 'id'];
const CREDIT_KEY = /^(credits|creditsUsed|credits_used|creditsCharged|credits_charged|creditCost|credit_cost|cost)$/i;

/**
 * The creation id in a submit tool_result: a field named like an id, matching CREATION_ID_RE, the only distinct one in
 * the result (several distinct ids = ambiguous = null). [unverified] field names, see the file comment.
 */
export function extractCreationId(text: string): string | null {
  const found = new Set<string>();
  for (const key of ID_KEYS) {
    for (const o of objects(parseJson(text))) {
      const v = o[key];
      if (typeof v === 'string' && CREATION_ID_RE.test(v)) found.add(v);
    }
    if (found.size > 0) break; // the most specific key wins
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** True when the text is JSON with any id-like field holding a value (an error answer that may name a creation). */
export function hasIdField(text: string): boolean {
  for (const o of objects(parseJson(text))) {
    for (const key of ID_KEYS) {
      const v = o[key];
      if ((typeof v === 'string' && v.trim() !== '') || typeof v === 'number') return true;
    }
  }
  return false;
}

/** Every string value inside a JSON text (none when it is not JSON). */
function strings(text: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (isObj(v)) for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(parseJson(text), 0);
  return out;
}

/** True when `s` appears verbatim in `text`, raw or as (part of) a decoded JSON string (JSON may escape "/" or "&"). */
export function appearsIn(s: string, text: string | undefined): boolean {
  if (!s || !text) return false;
  return text.includes(s) || strings(text).some((x) => x.includes(s));
}

/** True when `id` is a well-formed id that appears verbatim in `text`. */
export function idInText(id: string, text: string | undefined): boolean {
  return CREATION_ID_RE.test(id) && appearsIn(id, text);
}

/** Numbers and numeric strings compare equal ("6" vs 6); anything else must match exactly (see sameJson). */
export function sameArgs(asked: unknown, called: unknown): boolean {
  if (typeof asked === 'number' && typeof called === 'string' && called.trim() !== '') return Number(called) === asked;
  if (typeof asked === 'string' && typeof called === 'number' && asked.trim() !== '') return Number(asked) === called;
  if (Array.isArray(asked) || Array.isArray(called)) {
    if (!Array.isArray(asked) || !Array.isArray(called) || asked.length !== called.length) return false;
    return asked.every((x, i) => sameArgs(x, called[i]));
  }
  if (isObj(asked) && isObj(called)) {
    const ka = Object.keys(asked).filter((k) => asked[k] !== undefined);
    const kb = Object.keys(called).filter((k) => called[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => sameArgs(asked[k], called[k]));
  }
  return sameJson(asked, called);
}

/**
 * Credits a tool_result reports (for the creation `id` when given: an object that mentions the id), or null when it
 * reports none. Only numbers parsed from the tool's own JSON count, never the model's answer.
 */
export function extractCredits(text: string, id?: string): number | null {
  for (const o of objects(parseJson(text))) {
    if (id && !Object.values(o).some((v) => v === id)) continue;
    for (const [k, v] of Object.entries(o)) {
      if (CREDIT_KEY.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    }
  }
  return null;
}
