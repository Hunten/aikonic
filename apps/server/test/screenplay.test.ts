import { afterEach, describe, expect, it } from 'vitest';
import { buildExecutor } from '@serial/core/providers/registry';
import { estimate } from '@serial/core/cost/estimate';
import { getEpisode } from '@serial/core/db/repos/episodes';
import { loadFixtureScreenplay } from '@serial/core/screenplay/fixtures';
import { envelope, fakeClaude, type FakeCall } from '../../../packages/core/test/fake-claude';
import { adminLogin, harness, JSON_HEADERS, login, waitFor, type Harness } from './helpers';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const brief = { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' };

/** A screenplay that is not the fixture: other title, only one dialogue shot (the others silent). */
function nonFixture(_c: FakeCall) {
  const e = envelope('trailer-60');
  const so = e.structured_output as { title: string; shots: Record<string, unknown>[] };
  so.title = 'Tramvaiul de sticlă';
  let kept = false;
  for (const s of so.shots) {
    if (s.kind !== 'dialogue') continue;
    if (!kept) {
      kept = true;
      continue;
    }
    Object.assign(s, { kind: 'silent', dialogue: [] });
  }
  return { envelope: e };
}

describe('screenplay viewer API (B8)', () => {
  it('hybrid: a non-fixture screenplay, its warnings, the estimate from it, Claude calls used, expected calls in config', async () => {
    const fake = fakeClaude(nonFixture);
    h = await harness({ PROVIDER_MODE: 'hybrid' }, { executor: (env) => buildExecutor(env, { spawner: fake.spawner }) });
    const cookie = await adminLogin(h.app, await login(h.app));
    const get = async (url: string) => (await h!.app.inject({ method: 'GET', url, headers: { cookie } })).json() as Record<string, any>;
    expect((await get('/api/config')).claudeCalls).toEqual({ 60: 1 }); // one trailer call
    const created = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
    const id = (created.json() as { episode: { id: string } }).episode.id;
    await waitFor(async () => (await get(`/api/episodes/${id}`)).episode.status === 'AWAITING_COST_CONFIRM');

    const sp = await get(`/api/admin/episodes/${id}/screenplay`);
    expect(sp.screenplay.title).toBe('Tramvaiul de sticlă');
    expect(sp.screenplay.characters.map((c: { id: string }) => c.id)).toEqual(['c1', 'c2']);
    expect(Array.isArray(sp.warnings)).toBe(true);
    const est = await get(`/api/admin/episodes/${id}/estimate`);
    const fixtureEst = estimate(loadFixtureScreenplay(60), getEpisode(h.db, id)!.qualityProfile);
    const lipsync = (e: { lines: { step: string; count: number }[] }) => e.lines.find((l) => l.step === 'LIPSYNC')!.count;
    expect(lipsync(est.estimate)).toBe(1);
    expect(lipsync(fixtureEst)).toBeGreaterThan(1);
    expect(est.llm.calls).toBe(1);
    const detail = await get(`/api/admin/episodes/${id}`);
    expect(detail.llm.calls).toBe(1);
    expect(detail.screenplayProgress).toBeNull();
  });

  it('mock: no Claude calls are expected or used', async () => {
    h = await harness();
    const cookie = await login(h.app);
    const cfg = (await h.app.inject({ method: 'GET', url: '/api/config', headers: { cookie } })).json() as Record<string, unknown>;
    expect(cfg.claudeCalls).toBeNull();
  });
});
