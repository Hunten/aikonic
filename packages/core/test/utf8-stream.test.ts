import { afterEach, describe, expect, it, vi } from 'vitest';
import { realSpawner, utf8Collector } from '../src/providers/claude-cli/spawner';
import { sameArgs, StreamWatcher, type ToolCall } from '../src/providers/magnific-mcp/stream';

/**
 * docs/REVIEW-PIPELINE.md "Re-check 2" finding A: a multi-byte character split across two stdout chunks must never
 * corrupt a stream-json line (U+FFFD in a tool_use input = false violation, the film paused, a phantom rogue charge).
 */

const ASKED = {
  prompt: 'Ștefan își țâșnește în pădure; „Mâine” — ăâîșțĂÂÎȘȚ şţŞŢ',
  text: 'Bună seara, domnule Ionescu! Ce faceți?',
  duration: 6,
};
const LINE = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__magnific__video_generate', input: ASKED }] } })}\n`;
const BYTES = Buffer.from(LINE, 'utf8');

/** Feeds `chunks` through the decoder into a StreamWatcher whose guard demands exactly the asked arguments. */
function watch(chunks: Buffer[]): { calls: ToolCall[]; violation: string | null } {
  const w = new StreamWatcher(
    (call) => (sameArgs(ASKED, call.input) ? null : 'changed arguments'),
    () => {},
  );
  const dec = utf8Collector((t) => w.feed(t));
  for (const c of chunks) dec.write(c);
  dec.end();
  w.end();
  return { calls: w.state.calls, violation: w.violation };
}

describe('split UTF-8 in the stream-json reader', () => {
  it('the line has multi-byte characters (the test is sensitive: naive per-chunk decoding corrupts some splits)', () => {
    expect(BYTES.length).toBeGreaterThan(LINE.length);
    let corrupted = 0;
    for (let k = 1; k < BYTES.length; k++) {
      if ((BYTES.subarray(0, k).toString() + BYTES.subarray(k).toString()).includes('�')) corrupted++;
    }
    expect(corrupted).toBeGreaterThan(20);
  });

  it('split at every byte boundary (two chunks): never a violation, the arguments arrive intact', () => {
    for (let k = 1; k < BYTES.length; k++) {
      const r = watch([BYTES.subarray(0, k), BYTES.subarray(k)]);
      expect(r.violation, `split at byte ${k}`).toBeNull();
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.input).toEqual(ASKED);
    }
  });

  it('one byte per chunk: intact', () => {
    const r = watch([...BYTES].map((b) => Buffer.from([b])));
    expect(r.violation).toBeNull();
    expect(r.calls[0]!.input).toEqual(ASKED);
  });
});

describe('the real spawner decodes split characters (spawns node, never claude)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('a child that writes the line split at every byte boundary, with pauses between the halves', async () => {
    // The real spawner refuses to run under Vitest (it must never start claude here); it is allowed for this one
    // call, whose binary is node itself running a fixed script.
    vi.stubEnv('VITEST', '');
    const script = `
      const b = Buffer.from(${JSON.stringify(LINE)}, 'utf8');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      (async () => {
        for (let k = 1; k < b.length; k++) {
          process.stdout.write(b.subarray(0, k));
          await sleep(2);
          process.stdout.write(b.subarray(k));
          process.stderr.write(b.subarray(k - 1, k));
        }
      })();`;
    const chunks: string[] = [];
    const r = await realSpawner(process.execPath, ['-e', script], {
      env: { PATH: process.env.PATH ?? '' },
      cwd: process.cwd(),
      timeoutMs: 60_000,
      onStdout: (c) => chunks.push(c),
    });
    vi.unstubAllEnvs();
    expect(r.code).toBe(0);
    expect(chunks.length).toBeGreaterThan(1); // delivered in pieces (how many depends on the OS pipe and the load)
    expect(r.stdout).toBe(LINE.repeat(BYTES.length - 1));
    expect(chunks.join('')).toBe(r.stdout);
    expect(r.stdout.includes('�')).toBe(false);
    expect(r.stderr).toBe(BYTES.subarray(0, BYTES.length - 1).toString('utf8'));
    // Every line parses to the asked arguments.
    const w = new StreamWatcher((call) => (sameArgs(ASKED, call.input) ? null : 'changed arguments'), () => {});
    for (const c of chunks) w.feed(c);
    w.end();
    expect(w.violation).toBeNull();
    expect(w.state.calls).toHaveLength(BYTES.length - 1);
  }, 90_000);
});
