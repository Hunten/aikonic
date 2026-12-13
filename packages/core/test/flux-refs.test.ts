import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { spentToday } from '../src/db/repos/creditSpend';
import { createEpisode, getEpisode } from '../src/db/repos/episodes';
import { listShotsOrdered } from '../src/db/repos/shots';
import { listStepsByEpisode } from '../src/db/repos/steps';
import { isPreChargeRefusal, stripRequestId } from '../src/providers/magnific-mcp/batch';
import { frameCharacterIds, imageArgs, imageRefsFor, MAX_IMAGE_REFS, primaryCharacterId, startFramePrompt } from '../src/providers/magnific-mcp/tools';
import { buildExecutor } from '../src/providers/registry';
import { Runner } from '../src/runner/runner';
import type { ShotSpec } from '../src/screenplay/schema';
import { envelope } from './fake-claude';
import { fakeMcpKit, fakeMcpWorld, type FakeMcpOptions } from './fake-mcp';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

/**
 * The first real film (GREVA ELFILOR, 2026-12-12): Flux 1.1 (`flux-pro-plus`) took at most ONE reference; the refusal
 * was taken as an unknown outcome and the shots became still frames. Since 2026-12-13 images use Nano Banana 2 Lite:
 * one `image` reference per character in frame that has an image (at most 8, primary first), numbered in the prompt
 * in the same order; a clear pre-charge refusal is still retried once without references, nothing booked.
 * The error texts below are verbatim from that film's llm/ envelopes (no URL, no token).
 */

const REAL_2 = 'Model `flux-pro-plus` takes at most 1 references; 2 were sent. (request_id: ak-e6236c2bd51e78f6f10a8e3f2243a9b3)';
const REAL_3 = 'Model `flux-pro-plus` takes at most 1 references; 3 were sent. (request_id: ak-e70a3643661b812f789b9a06691d6fa0)';
const REAL_NO_RID = 'Model `flux-pro-plus` takes at most 1 references; 2 were sent.';

describe('pre-charge refusal: the real Flux 1.1 reference error', () => {
  it.each([REAL_2, REAL_3, REAL_NO_RID])('%j is a clear pre-charge refusal', (text) => {
    expect(isPreChargeRefusal(text)).toBe(true);
  });
  it('the request id is removed before classifying; anything else still fails closed', () => {
    expect(stripRequestId(REAL_2)).not.toMatch(/ak-|request/);
    expect(isPreChargeRefusal('takes at most 1 references; 2 were sent, creation cr-1 queued')).toBe(false);
    expect(isPreChargeRefusal('takes at most 1 references (id: cr-9)')).toBe(false);
    expect(isPreChargeRefusal('Request timed out (request_id: ak-1234)')).toBe(false);
    expect(isPreChargeRefusal('(request_id: ak-1234)')).toBe(false);
    expect(isPreChargeRefusal('takes at most 1 references; not enough credits')).toBe(false);
  });
});

describe('one image reference per character in frame', () => {
  const spec = (o: Partial<ShotSpec>): ShotSpec =>
    ({ id: 's', kind: 'silent', durationSec: 6, sceneLocation: 'x', characters: [], startFramePrompt: 'Wide shot.', videoMotionPrompt: 'Still.', dialogue: [], ...o }) as ShotSpec;
  const chars = [
    { id: 'c1', name: 'Ana', visualDescription: 'woman of 40, short grey hair, blue tram uniform' },
    { id: 'c2', name: 'Mihai', visualDescription: 'man of 70, grey coat, old hat' },
    { id: 'c3', name: 'Ioana', visualDescription: 'girl of 10, red raincoat' },
  ];
  const ids = (r: { identifier: string }[]) => r.map((x) => x.identifier);
  it('imageArgs sends type image, at most MAX_IMAGE_REFS (8), in the given order', () => {
    expect(MAX_IMAGE_REFS).toBe(8);
    const a = imageArgs('p', '16:9', ['r1', 'r2', 'r3']) as { references: unknown[]; mode: string };
    expect(a.mode).toBe('imagen-nano-banana-2-lite');
    expect(a).not.toHaveProperty('resolution');
    expect(a.references).toEqual(['r1', 'r2', 'r3'].map((identifier) => ({ type: 'image', identifier })));
    expect((imageArgs('p', '16:9', Array.from({ length: 12 }, (_, i) => `r${i}`)) as { references: unknown[] }).references).toHaveLength(8);
    expect(imageArgs('p', '16:9', [])).not.toHaveProperty('references');
  });
  it('several characters -> several refs: primary (speaker) first, then frame order, no duplicates', () => {
    const refs = { c1: 'R1', c2: 'R2', c3: 'R3' };
    const dlg = spec({ kind: 'dialogue', characters: ['c1', 'c2', 'c3', 'c2'], dialogue: [{ characterId: 'c2', line: 'Da.', offsetSec: 0 }] });
    expect(primaryCharacterId(dlg)).toBe('c2');
    expect(ids(imageRefsFor(dlg, refs, chars))).toEqual(['R2', 'R1', 'R3']);
    expect(ids(imageRefsFor(spec({ characters: ['c3', 'c1'] }), refs, chars))).toEqual(['R3', 'R1']);
    expect(ids(imageRefsFor(spec({ characters: ['c1', 'c2'] }), { c1: 'R1', c2: 'R1' }, chars))).toEqual(['R1']); // same id once
    expect(imageRefsFor(spec({ characters: [] }), refs, chars)).toEqual([]);
    expect(imageRefsFor(spec({ characters: ['c1'] }), undefined, chars)).toEqual([]);
    expect(imageRefsFor(spec({ characters: ['cX'] }), { cX: 'RX' }, chars)).toEqual([]); // unknown character: no ref
  });
  it('the prompt numbers the references in exactly the order sent and keeps every description verbatim', () => {
    const s = spec({ characters: ['c3', 'c1', 'c2'] });
    const refs = imageRefsFor(s, { c1: 'R1', c2: 'R2', c3: 'R3' }, chars);
    const p = startFramePrompt(s, chars, null, refs);
    expect(p).toContain('Reference image 1 is Ioana, Reference image 2 is Ana, Reference image 3 is Mihai.');
    expect(p).toMatch(/reference images only for each person's face, hair and outfit, not for the background, framing or pose/);
    for (const c of chars) expect(p).toContain(c.visualDescription);
    expect(imageArgs(p, '16:9', ids(refs)).references).toEqual(['R3', 'R1', 'R2'].map((identifier) => ({ type: 'image', identifier })));
  });
  it('a character without an image is described in words and does not shift the numbering', () => {
    const s = spec({ characters: ['c1', 'c2', 'c3'] });
    const refs = imageRefsFor(s, { c1: 'R1', c3: 'R3' }, chars);
    expect(ids(refs)).toEqual(['R1', 'R3']);
    const p = startFramePrompt(s, chars, null, refs);
    expect(p).toContain('Reference image 1 is Ana, Reference image 2 is Ioana.');
    expect(p).not.toContain('Reference image 3');
    expect(p).not.toMatch(/Reference image \d is Mihai/);
    expect(p).toContain(chars[1]!.visualDescription);
  });
  it('the cap: at most 8 references and 8 numbers, even with more characters in frame', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ id: `k${i}`, name: `N${i}`, visualDescription: `person ${i}` }));
    const s = spec({ characters: many.map((c) => c.id) });
    const refs = imageRefsFor(s, Object.fromEntries(many.map((c) => [c.id, `R${c.id}`])), many);
    expect(refs).toHaveLength(8);
    const p = startFramePrompt(s, many, null, refs);
    expect(p).toContain('Reference image 8 is N7.');
    expect(p).not.toContain('Reference image 9');
    for (const c of many) expect(p).toContain(c.visualDescription);
  });
  it('without references (the retry after a refusal) no reference number is mentioned', () => {
    const p = startFramePrompt(spec({ characters: ['c1', 'c2'] }), chars, null, []);
    expect(p).not.toMatch(/Reference image|reference images/i);
    for (const c of chars.slice(0, 2)) expect(p).toContain(c.visualDescription);
  });
});

// ---------- whole films with the fake Magnific (nothing real is spawned or paid) ----------

let tmp: ReturnType<typeof tempDir>;
let db: Db;
const runners: Runner[] = [];
const LIVE = { PROVIDER_MODE: 'live', COST_CONFIRM: 'auto', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli' } as const;

beforeEach(() => {
  tmp = tempDir('serial-flux-');
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  for (const r of runners.splice(0)) r.stop();
  db.close();
  tmp.cleanup();
});

/** The trailer fixture with several characters in three shots (as in the real film). */
function multiCharTrailer(): Record<string, unknown> {
  const env = structuredClone(envelope('trailer-60')) as { structured_output: { shots: { characters: string[] }[] }; result?: string };
  const shots = env.structured_output.shots;
  shots[1]!.characters = ['c1', 'c2'];
  shots[4]!.characters = ['c2', 'c1'];
  shots[7]!.characters = ['c1', 'c2'];
  env.result = JSON.stringify(env.structured_output);
  return env;
}

let currentEp = '';
async function runFilm(o: FakeMcpOptions) {
  const world = fakeMcpWorld({
    ...o,
    intercept: (l) => (l.kind === 'trailer' ? { envelope: multiCharTrailer(), code: 0 } : undefined),
  });
  const env = testEnv({ ...LIVE });
  const executor = buildExecutor(env, { spawner: world.spawner, fetcher: world.fetcher, kit: fakeMcpKit(), batchWindowMs: 15, backoffMs: 5 });
  const ep = createEpisode(db, sampleEpisodeInput(testEnv({ ...LIVE }), 60));
  currentEp = ep.id;
  const runner = new Runner({ db, env, dataDir: tmp.dir, executor, intervalMs: 10, skipLock: true });
  runners.push(runner);
  runner.start();
  const end = Date.now() + 40_000;
  while (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(getEpisode(db, ep.id)!.status)) {
    if (Date.now() > end) throw new Error('film did not end');
    await new Promise((r) => setTimeout(r, 5));
  }
  return { world, ep, steps: listStepsByEpisode(db, ep.id) };
}

describe('films with several characters per shot', () => {
  it('every character image is sent as a reference, in order, with matching numbering; no refusal, nothing booked twice', async () => {
    const { world, ep, steps } = await runFilm({});
    expect(getEpisode(db, ep.id)!.status).toBe('COMPLETED');
    expect(world.refusals).toEqual([]); // was 3 refused submits (one per multi-character shot)
    const frames = steps.filter((s) => s.step === 'START_FRAME');
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((s) => s.status === 'DONE')).toBe(true);
    expect(steps.some((s) => s.subject === 'fallback')).toBe(false); // no still-frame substitute
    const refOf = new Map(steps.filter((s) => s.step === 'REF_IMAGE').map((s) => [s.subject, s.remoteRef]));
    const names = new Map((getEpisode(db, ep.id)!.characters ?? []).map((c) => [c.id, c.name]));
    let multi = 0;
    for (const f of frames) {
      const c = [...world.creations.values()].find((x) => x.key === f.id)!;
      const refs = (c.args.references as { type: string; identifier: string }[] | undefined) ?? [];
      const shot = listShotsOrdered(db, ep.id).find((s) => s.id === f.shotId)!;
      const inFrame = frameCharacterIds(shot.spec).filter((id) => refOf.get(id));
      // The runner waited for every character's image: one reference per character in frame, primary first.
      expect(refs).toEqual(inFrame.map((id) => ({ type: 'image', identifier: refOf.get(id) })));
      inFrame.forEach((id, i) => expect(String(c.args.prompt)).toContain(`Reference image ${i + 1} is ${names.get(id)}`));
      expect(String(c.args.prompt)).not.toContain(`Reference image ${inFrame.length + 1} `);
      if (refs.length >= 2) multi++;
    }
    expect(multi).toBeGreaterThanOrEqual(3);
    // The shot with c2 first puts c2's image first.
    const c2first = frames.map((f) => [...world.creations.values()].find((x) => x.key === f.id)!).find((c) => (c.args.references as { identifier: string }[] | undefined)?.[0]?.identifier === refOf.get('c2'));
    expect(c2first).toBeDefined();
    expect(spentToday(db)).toBe(world.charged());
  }, 45_000);

  it('a reference Magnific still refuses: retried ONCE without references, bought once, the refusal is never booked', async () => {
    const { world, ep, steps } = await runFilm({ maxImageRefs: 0 });
    expect(getEpisode(db, ep.id)!.status).toBe('COMPLETED');
    const refused = steps.filter((s) => s.step === 'START_FRAME' && world.refusals.some((r) => r.key === s.id));
    expect(refused.length).toBeGreaterThan(0);
    for (const s of refused) {
      expect(world.submitsOf(s.id)).toBe(2); // the refused call + one retry, never 3
      expect(world.boughtFor(s.id)).toBe(1);
      expect(s.status).toBe('DONE');
      const made = [...world.creations.values()].find((c) => c.key === s.id)!;
      expect(made.args).not.toHaveProperty('references');
      expect(String(made.args.prompt)).not.toMatch(/Reference image/);
      expect(s.credits).toBe(made.credits); // the refused call booked nothing (was +50 per refusal on Flux)
    }
    expect(steps.some((s) => s.subject === 'fallback')).toBe(false);
    expect(spentToday(db)).toBe(world.charged());
  }, 45_000);

  it('a start frame waits for ALL its characters: a slow second image still ends up in every frame that shows it', async () => {
    let released = false;
    const { world, ep, steps } = await runFilm({
      // Holds the launch that carries c2's character image for 400 ms (frames of c1 could otherwise go without it).
      holdSubmit: (items) => {
        if (released) return undefined;
        const c2 = listStepsByEpisode(db, currentEp).find((s) => s.step === 'REF_IMAGE' && s.subject === 'c2');
        if (!c2 || !items.some((i) => i.key === c2.id)) return undefined;
        released = true;
        return new Promise((r) => setTimeout(r, 400));
      },
    });
    expect(released).toBe(true);
    expect(getEpisode(db, ep.id)!.status).toBe('COMPLETED');
    const c2ref = steps.find((s) => s.step === 'REF_IMAGE' && s.subject === 'c2')!.remoteRef;
    const shots = listShotsOrdered(db, ep.id);
    for (const f of steps.filter((s) => s.step === 'START_FRAME')) {
      const shot = shots.find((s) => s.id === f.shotId)!;
      if (!shot.spec.characters.includes('c2')) continue;
      const c = [...world.creations.values()].find((x) => x.key === f.id)!;
      expect((c.args.references as { identifier: string }[]).map((r) => r.identifier)).toContain(c2ref);
    }
    expect(spentToday(db)).toBe(world.charged());
  }, 45_000);

  it('a character image that fails does not block: frames go with the other images, numbering unshifted, film ends', async () => {
    // The first image submit answers with a plain tool error (not a refusal): that character image fails for good.
    const { world, ep, steps } = await runFilm({ submitToolError: { op: 'image', text: 'Internal error', create: false, times: 1 } });
    expect(getEpisode(db, ep.id)!.status).toBe('COMPLETED');
    const failed = steps.filter((s) => s.step === 'REF_IMAGE' && s.status === 'FAILED');
    expect(failed).toHaveLength(1);
    const lost = failed[0]!.subject;
    const ok = new Map(steps.filter((s) => s.step === 'REF_IMAGE' && s.status === 'DONE').map((s) => [s.subject, s.remoteRef]));
    const chars = getEpisode(db, ep.id)!.characters ?? [];
    const shots = listShotsOrdered(db, ep.id);
    let checked = 0;
    for (const f of steps.filter((s) => s.step === 'START_FRAME' && s.status === 'DONE')) {
      const shot = shots.find((s) => s.id === f.shotId)!;
      if (!shot.spec.characters.includes(lost)) continue;
      const c = [...world.creations.values()].find((x) => x.key === f.id)!;
      const want = frameCharacterIds(shot.spec).filter((id) => ok.get(id));
      expect(((c.args.references as { identifier: string }[] | undefined) ?? []).map((r) => r.identifier)).toEqual(want.map((id) => ok.get(id)));
      want.forEach((id, i) => expect(String(c.args.prompt)).toContain(`Reference image ${i + 1} is ${chars.find((x) => x.id === id)!.name}`));
      expect(String(c.args.prompt)).not.toContain(`Reference image ${want.length + 1} `);
      expect(String(c.args.prompt)).toContain(chars.find((x) => x.id === lost)!.visualDescription); // still in words
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
    // The failed call is an unknown outcome (the creation may exist): booked once at its estimate, never re-bought.
    expect(spentToday(db)).toBe(world.charged() + 60);
  }, 45_000);
});
