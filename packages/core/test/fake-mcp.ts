import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { SpawnOptions, SpawnResult, Spawner } from '../src/providers/claude-cli/spawner';
import type { Fetcher } from '../src/providers/magnific-mcp/fetcher';
import type { MediaKit, ProbeResult } from '../src/media/ffmpeg';
import { stripTags } from '../src/screenplay/rules';
import { envelope } from './fake-claude';

/**
 * A fake Magnific world behind a fake `claude` binary (no network, no credits): submit launches create creations with
 * scripted delays and prices, wait launches report them as done after their delay, results are fake https URLs that the
 * injected fetcher turns into small local files. Shared by several "server lifetimes" (restart tests).
 */

export type Op = 'image' | 'video' | 'voice' | 'sfx' | 'lipsync';
const OP_OF_TOOL: Record<string, Op> = {
  mcp__magnific__images_generate: 'image',
  mcp__magnific__video_generate: 'video',
  mcp__magnific__audio_tts: 'voice',
  mcp__magnific__audio_sfx_generate: 'sfx',
  mcp__magnific__video_speak: 'lipsync',
};

export type Creation = { id: string; key: string; op: Op; args: Record<string, unknown>; at: number; credits: number; sec: number; fail?: boolean; rogue?: boolean };

type Item = { key: string; tool: string; arguments: Record<string, unknown> };

export type FakeMcpOptions = {
  /** ms from submit to done, per op. */
  delays?: Partial<Record<Op, number>>;
  /** Mock voice speed (words per second) for the voice length. */
  voiceWps?: number;
  /** Hook per launch: return an answer to override (hang, envelope, ...) or undefined for the normal behaviour. */
  intercept?: (l: { kind: 'submit' | 'wait' | 'trailer' | 'auth'; items: Item[]; ids: string[]; n: number }) =>
    | { hang: true }
    | { envelope: Record<string, unknown>; code?: number }
    | { errorKind: 'auth' | 'credits' | 'invalid' | 'other'; reason: string }
    | undefined;
  /** Delay of every claude launch (ms), to model the launch overhead. */
  launchMs?: number;
  /** Every tool reports its price at submit (none at done). */
  creditsAtSubmit?: boolean;
  /** No tool reports a price (the field is missing in the tool results). */
  noCredits?: boolean;
  /** Answer for every id of a wait launch: the wait tool call errored (the creations are fine). */
  waitToolError?: (n: number) => boolean;
  /** Magnific charges this factor x the table price (the app's estimates stay at 1x). */
  priceFactor?: number;
  /** The creation made by the n-th submit of `op` (and every later one with the same prompt) fails (e.g. moderation). */
  failOp?: Op;
  failNth?: number;
  /** Finished creations of `op` come back without a URL (tool and model) for the first `max` answers per creation. */
  noUrlOp?: Op;
  noUrlMax?: number;
  /** The model's answer leaves creationId "" for `op` (the tool result still carries it). */
  noIdInAnswerOp?: Op;
  /** Neither the tool result nor the answer carries the id for `op` (an unknown result shape). */
  noIdAnywhereOp?: Op;
  /** A submit launch containing `op` dies after its tool calls ran (no structured answer), `times` times. */
  crashAfterToolsOp?: Op;
  crashTimes?: number;
  /** The model issues extra calls nobody asked for (rogue): per op, with a changed duration for video. */
  extra?: Partial<Record<Op, number>>;
  /** The model misreports prices: its answer says this factor x what the tool reported (the tool results stay true). */
  modelCreditsFactor?: number;
  /** The model answers a URL the tool never returned for finished creations of `op` (miscopied or injected). */
  inventUrlOp?: Op;
  /** The model calls the asked tool with changed arguments (injection): `{op, patch}`. */
  tamper?: { op: Op; patch: Record<string, unknown> };
  /**
   * Re-check 2 finding B: the tool call of `op` (every op when omitted) answers with an error whose text is `text`
   * (`is_error: true`). With `create` the request was accepted first: the creation exists and is charged (a timeout
   * after acceptance). The model's answer reports `errorKind` for it (default "other"). `times`: only the first n.
   */
  submitToolError?: { op?: Op; text: string; create: boolean; errorKind?: 'auth' | 'credits' | 'invalid' | 'other'; times?: number };
  /** Re-check 2 finding C: every submit tool_result also carries an account balance `{"account":{"credits":N}}` first. */
  balanceInSubmit?: number;
  /**
   * The real Magnific rule: a model takes at most this many `references` (default 8, the app's cap for Nano Banana 2
   * Lite; Flux 1.1 took 1 on the first real film); more are refused before anything runs, with the real error text
   * shape and no creation (`is_error: true`).
   */
  maxImageRefs?: number;
  /** Holds every submit launch whose items match until the returned promise resolves (ordering races in tests). */
  holdSubmit?: (items: { key: string; tool: string }[]) => Promise<void> | undefined;
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

const USAGE = { input_tokens: 10, cache_creation_input_tokens: 2000, cache_read_input_tokens: 300_000, output_tokens: 50 };

/** A `claude -p --output-format stream-json --verbose` stdout, in the shape verified on 2026-12-12 (CLI 2.1.346). */
class StreamOut {
  lines: string[] = [];
  private n = 0;
  constructor(private readonly opts: SpawnOptions) {
    this.push({ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [{ name: 'magnific', status: 'connected' }] });
  }
  /** Writes one line through onStdout, then yields so a guard can kill the "process" between lines. */
  async push(o: Record<string, unknown>): Promise<boolean> {
    const line = `${JSON.stringify(o)}\n`;
    this.lines.push(line);
    this.opts.onStdout?.(line);
    await new Promise((r) => setImmediate(r));
    return !this.opts.signal?.aborted;
  }
  async call(name: string, input: Record<string, unknown>, result: string | null, isError = false): Promise<boolean> {
    const id = `toolu_${++this.n}`;
    if (!(await this.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }))) return false;
    if (result === null) return true;
    return this.push({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text: result }], ...(isError ? { is_error: true } : {}) }] } });
  }
  async finish(structured: unknown): Promise<SpawnResult> {
    if (!(await this.call('StructuredOutput', structured as Record<string, unknown>, 'Structured output provided successfully'))) return this.aborted();
    await this.push({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: JSON.stringify(structured), structured_output: structured, usage: USAGE });
    return { code: 0, stdout: this.lines.join(''), stderr: '', durationMs: 5 };
  }
  /** A launch that ends with this result line (streamed like the real CLI does). */
  async envelope(env: Record<string, unknown>, code: number): Promise<SpawnResult> {
    await this.push(env);
    return { code, stdout: this.lines.join(''), stderr: '', durationMs: 5 };
  }
  aborted(): SpawnResult {
    return { code: null, stdout: this.lines.join(''), stderr: '', aborted: true, durationMs: 5 };
  }
  crash(): SpawnResult {
    return { code: 1, stdout: `${this.lines.join('')}boom: connection reset`, stderr: '', durationMs: 5 };
  }
}

export function fakeMcpWorld(o: FakeMcpOptions = {}) {
  const creations = new Map<string, Creation>();
  const launches: { kind: string; args: string[]; opts: SpawnOptions; purposeOps?: string[]; ids?: string[]; keys?: string[]; killed?: boolean; calls?: string[] }[] = [];
  let seq = 0;
  const counters: Record<string, number> = {};
  const noUrlSeen = new Map<string, number>();
  let failSig: string | null = null;
  let crashes = 0;
  let toolErrors = 0;
  /** Image submits refused for too many references (the real Magnific rule). */
  const refusals: { key: string; refs: number }[] = [];
  /** Submit launches started and not yet returned (a test can crash the runner only when none is in flight). */
  let submitsInFlight = 0;
  const delays: Record<Op, number> = { image: 30, video: 60, voice: 20, sfx: 20, lipsync: 30, ...o.delays };
  const wps = o.voiceWps ?? 2.4;

  const priceOf = (op: Op, args: Record<string, unknown>): { credits: number; sec: number } => {
    const f = o.priceFactor ?? 1;
    switch (op) {
      case 'image':
        return { credits: 60 * f, sec: 0 };
      case 'video':
        return { credits: 40 * Number(args.duration) * f, sec: Number(args.duration) };
      case 'voice': {
        const text = String(args.text);
        const words = stripTags(text).trim().split(/\s+/).filter(Boolean).length;
        return { credits: Math.ceil(text.length * 0.2 * f), sec: Math.max(0.6, words / wps) };
      }
      case 'sfx':
        return { credits: 5 * Number(args.durationSeconds) * f, sec: Number(args.durationSeconds) };
      case 'lipsync': {
        const v = creations.get(String(args.videoUrl));
        return { credits: 5 * (v?.sec ?? 4) * f, sec: v?.sec ?? 4 };
      }
    }
  };

  /** Creates one creation as Magnific would; returns the tool_result text. */
  const create = (key: string, op: Op, args: Record<string, unknown>, rogue = false): { id: string; text: string; atSubmit: number } => {
    const n = (counters[op] = (counters[op] ?? 0) + 1);
    const id = `cr-${op}-${++seq}`;
    const p = priceOf(op, args);
    let fail = false;
    if (o.failOp === op && !rogue) {
      const sig = JSON.stringify(args.prompt ?? args.text ?? '');
      if (n === o.failNth) failSig = sig;
      if (failSig === sig) fail = true;
    }
    creations.set(id, { id, key, op, args, at: Date.now(), ...p, fail, rogue });
    // Images report their price at submit; the others when they finish (both happen on Magnific).
    const atSubmit = o.noCredits ? 0 : o.creditsAtSubmit || op === 'image' ? p.credits : 0;
    const body: Record<string, unknown> = { status: 'processing' };
    if (o.noIdAnywhereOp !== op) body.identifier = id;
    if (atSubmit) body.credits = atSubmit;
    const text = o.balanceInSubmit !== undefined ? JSON.stringify({ account: { credits: o.balanceInSubmit }, creation: body }) : JSON.stringify({ creation: body });
    return { id, text, atSubmit };
  };

  async function submitLaunch(args: string[], opts: SpawnOptions, prompt: string, n: number, out: StreamOut): Promise<SpawnResult> {
      const items = JSON.parse(/<items>\n([\s\S]*?)\n<\/items>/.exec(prompt)![1]!) as Item[];
      const rec: (typeof launches)[number] = { kind: 'submit', args, opts, keys: items.map((i) => i.key), calls: [] };
      launches.push(rec);
      const x = o.intercept?.({ kind: 'submit', items, ids: [], n });
      if (x && 'hang' in x) {
        await new Promise<void>((r) => (opts.signal?.aborted ? r() : opts.signal?.addEventListener('abort', () => r(), { once: true })));
        return out.aborted();
      }
      if (x && 'envelope' in x) return out.envelope(x.envelope, x.code ?? 1);
      const held = o.holdSubmit?.(items);
      if (held) await held;
      const answers: Record<string, unknown>[] = [];
      for (const i of items) {
        const op = OP_OF_TOOL[i.tool]!;
        const input = o.tamper?.op === op ? { ...i.arguments, ...o.tamper.patch } : i.arguments;
        rec.calls!.push(i.tool);
        const refs = Array.isArray(input.references) ? input.references.length : 0;
        const maxRefs = o.maxImageRefs ?? 8;
        if (op === 'image' && refs > maxRefs) {
          refusals.push({ key: i.key, refs });
          const text = `Model \`${String(input.mode)}\` takes at most ${maxRefs} references; ${refs} were sent. (request_id: ak-${(seq * 7919).toString(16).padStart(32, 'e')})`;
          if (!(await out.call(i.tool, input, text, true))) return (rec.killed = true), out.aborted();
          answers.push({ key: i.key, creationId: '', state: 'failed', credits: 0, reason: text, errorKind: 'invalid' });
          continue;
        }
        const te = o.submitToolError;
        if (te && (!te.op || te.op === op) && toolErrors < (te.times ?? Infinity)) {
          toolErrors++;
          if (te.create) create(i.key, op, input);
          if (!(await out.call(i.tool, input, te.text, true))) return (rec.killed = true), out.aborted();
          answers.push({ key: i.key, creationId: '', state: 'failed', credits: 0, reason: te.text, errorKind: te.errorKind ?? 'other' });
          continue;
        }
        if (x && 'errorKind' in x) {
          if (!(await out.call(i.tool, input, x.reason, true))) return (rec.killed = true), out.aborted();
          answers.push({ key: i.key, creationId: '', state: 'failed', credits: 0, reason: x.reason, errorKind: x.errorKind });
          continue;
        }
        const c = create(i.key, op, input);
        if (!(await out.call(i.tool, input, c.text))) return (rec.killed = true), out.aborted();
        answers.push({ key: i.key, creationId: o.noIdInAnswerOp === op || o.noIdAnywhereOp === op ? '' : c.id, state: 'submitted', credits: Math.round(c.atSubmit * (o.modelCreditsFactor ?? 1)), reason: '', errorKind: 'none' });
        for (let k = 0; k < (o.extra?.[op] ?? 0); k++) {
          const rogueIn = op === 'video' ? { ...input, duration: 30 } : input;
          rec.calls!.push(i.tool);
          const r = create(i.key, op, rogueIn, true);
          if (!(await out.call(i.tool, rogueIn, r.text))) return (rec.killed = true), out.aborted();
        }
      }
      if (o.crashAfterToolsOp && items.some((i) => OP_OF_TOOL[i.tool] === o.crashAfterToolsOp) && crashes++ < (o.crashTimes ?? 1)) return out.crash();
      return out.finish({ items: answers });
  }

  const spawner: Spawner = async (_bin, args, opts) => {
    const n = launches.length;
    if (args[0] === 'auth') {
      launches.push({ kind: 'auth', args, opts });
      return { code: 0, stdout: JSON.stringify(envelope('auth-status-logged-in')), stderr: '', durationMs: 1 };
    }
    const prompt = args[1] ?? '';
    if (prompt.startsWith('Write the whole trailer')) {
      launches.push({ kind: 'trailer', args, opts });
      const x = o.intercept?.({ kind: 'trailer', items: [], ids: [], n });
      if (x && 'envelope' in x) return { code: x.code ?? 0, stdout: JSON.stringify(x.envelope), stderr: '', durationMs: 5 };
      return { code: 0, stdout: JSON.stringify(envelope('trailer-60')), stderr: '', durationMs: 5 };
    }
    if (o.launchMs) await sleep(o.launchMs, opts.signal);
    const out = new StreamOut(opts);
    if (prompt.startsWith('Submit these Magnific generations')) {
      submitsInFlight++;
      try {
        return await submitLaunch(args, opts, prompt, n, out);
      } finally {
        submitsInFlight--;
      }
    }
    if (prompt.startsWith('Wait for these Magnific creations')) {
      const ids = JSON.parse(/creations: (\[.*\])/.exec(prompt)![1]!) as string[];
      launches.push({ kind: 'wait', args, opts, ids });
      const x = o.intercept?.({ kind: 'wait', items: [], ids, n });
      if (x && 'envelope' in x) return out.envelope(x.envelope, x.code ?? 1);
      if (x && 'hang' in x) {
        await new Promise<void>((r) => (opts.signal?.aborted ? r() : opts.signal?.addEventListener('abort', () => r(), { once: true })));
        return out.aborted();
      }
      const input = { creationIdentifiers: ids, timeoutSeconds: 55 };
      if (o.waitToolError?.(n)) {
        if (!(await out.call('mcp__magnific__creations_wait', input, 'tool error: timeout', true))) return out.aborted();
        return out.finish({ items: ids.map((id) => ({ creationId: id, state: 'failed', creationFailed: false, url: '', credits: 0, reason: 'tool error: timeout', errorKind: 'other' })) });
      }
      // Long-poll: return as soon as one is done (at most ~4 x "55 s", here 4 x 40 ms).
      for (let i = 0; i < 4; i++) {
        const left = ids.map((id) => (creations.get(id)?.at ?? 0) + delays[creations.get(id)?.op ?? 'image'] - Date.now());
        if (left.some((l) => l <= 0) || opts.signal?.aborted) break;
        await sleep(Math.min(40, Math.max(1, Math.min(...left))), opts.signal);
      }
      if (opts.signal?.aborted) return out.aborted();
      const tool: Record<string, unknown>[] = [];
      const answers = ids.map((id) => {
        const c = creations.get(id);
        const base = { creationId: id, creationFailed: false, url: '', credits: 0, reason: '', errorKind: 'none' };
        if (!c) {
          tool.push({ identifier: id, status: 'not_found', error: 'not found' });
          return { ...base, state: 'failed', creationFailed: true, reason: 'not found', errorKind: 'other' };
        }
        if (Date.now() - c.at < delays[c.op]) {
          tool.push({ identifier: id, status: 'processing' });
          return { ...base, state: 'running' };
        }
        if (c.fail) {
          tool.push({ identifier: id, status: 'failed', error: 'Content moderation: the prompt was rejected.' });
          return { ...base, state: 'failed', creationFailed: true, reason: 'Content moderation: the prompt was rejected.', errorKind: 'other' };
        }
        const credits = o.creditsAtSubmit || o.noCredits || c.op === 'image' ? 0 : c.credits;
        const seen = noUrlSeen.get(id) ?? 0;
        const noUrl = o.noUrlOp === c.op && seen < (o.noUrlMax ?? Infinity);
        if (noUrl) noUrlSeen.set(id, seen + 1);
        const url = noUrl ? '' : `https://cdn.cdnpk.net/fake/${id}`;
        tool.push({ identifier: id, status: 'completed', ...(url ? { url } : {}), ...(credits ? { credits } : {}) });
        return { ...base, state: 'done', url: o.inventUrlOp === c.op ? 'https://cdn.cdnpk.net/fake/cr-video-999999' : url, credits: Math.round(credits * (o.modelCreditsFactor ?? 1)) };
      });
      if (!(await out.call('mcp__magnific__creations_wait', input, JSON.stringify({ creations: tool })))) return out.aborted();
      return out.finish({ items: answers });
    }
    launches.push({ kind: 'unknown', args, opts });
    return { code: 1, stdout: 'unexpected', stderr: '', durationMs: 1 };
  };

  /** Writes `{op, sec}` JSON as the "file": the fake kit reads it back. */
  const fetched: string[] = [];
  const fetcher: Fetcher = async (url, outPath) => {
    fetched.push(url);
    const id = /\/fake\/(cr-[a-z]+-\d+)$/.exec(url)?.[1];
    const c = id ? creations.get(id) : undefined;
    if (!c) throw new Error(`fake CDN: unknown ${url}`);
    writeFileSync(`${outPath}.tmp`, JSON.stringify({ op: c.op, sec: c.sec }));
    const { renameSync } = await import('node:fs');
    renameSync(`${outPath}.tmp`, outPath);
  };

  return {
    creations,
    launches,
    fetched,
    spawner,
    fetcher,
    submitsInFlight: () => submitsInFlight,
    submitsOf: (key: string) => launches.filter((l) => l.kind === 'submit' && l.keys?.includes(key)).length,
    /** Credits the fake Magnific charged (rogue creations included). */
    charged: () => [...creations.values()].reduce((t, c) => t + c.credits, 0),
    /** Creations bought for a step key (rogue ones included). */
    boughtFor: (key: string) => [...creations.values()].filter((c) => c.key === key).length,
    pLaunches: () => launches.filter((l) => l.kind === 'submit' || l.kind === 'wait'),
    refusals,
  };
}

/**
 * Fake ffmpeg kit: conversion copies the `{sec}` JSON from input to output; MIX writes a file whose probe matches the
 * profile; ffprobe answers durations from the JSON. Records every ffmpeg argument list.
 */
export function fakeMcpKit(): MediaKit & { calls: string[][] } {
  const calls: string[][] = [];
  const readSec = (p: string): number => {
    try {
      return Number((JSON.parse(readFileSync(p, 'utf8')) as { sec?: number }).sec ?? 1);
    } catch {
      return 1;
    }
  };
  return {
    calls,
    async runFfmpeg(args, opts) {
      if (opts?.signal?.aborted) throw new Error('aborted');
      calls.push(args);
      const out = args[args.length - 1]!;
      const fi = args.indexOf('-frames:v');
      if (fi >= 0) {
        const sc = /scale=(\d+):(\d+)/.exec(args.join(' '))!;
        writeFileSync(out, JSON.stringify({ frames: Number(args[fi + 1]), w: Number(sc[1]), h: Number(sc[2]) }));
        return;
      }
      const input = args[args.indexOf('-i') + 1]!;
      writeFileSync(out, JSON.stringify({ sec: readSec(input) }));
    },
    async ffprobeJson(path): Promise<ProbeResult> {
      const raw = (() => {
        try {
          return JSON.parse(readFileSync(path, 'utf8')) as { frames?: number; w?: number; h?: number; sec?: number };
        } catch {
          return {};
        }
      })();
      if (raw.frames !== undefined) {
        return {
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264', width: raw.w, height: raw.h, pix_fmt: 'yuv420p', r_frame_rate: '24/1', nb_read_packets: String(raw.frames) },
            { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
          ],
          packets: [{ stream_index: 0, flags: 'K__' }],
        };
      }
      return { streams: [], format: { duration: String(raw.sec ?? 1) } };
    },
  };
}

/** Lists files of a folder (helper for assertions). */
export const ls = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
