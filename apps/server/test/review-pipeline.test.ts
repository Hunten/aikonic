import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createChunk } from '@serial/core/db/repos/chunks';
import { applyEpisodeEvent, getEpisode, updateEpisode } from '@serial/core/db/repos/episodes';
import { EVENT_TYPES, insertEvent } from '@serial/core/db/repos/events';
import { applyShotEvent, createShot, getShot } from '@serial/core/db/repos/shots';
import { createStep, getStep, applyStepEvent } from '@serial/core/db/repos/steps';
import { loadFixtureScreenplay } from '@serial/core/screenplay/fixtures';
import { adminLogin, harness, JSON_HEADERS, login, sseClient, waitFor, type Harness } from './helpers';

/**
 * docs/REVIEW-PIPELINE.md MUST FIX items 2 (a visitor's shot Retry never re-buys) and 5 (no credit numbers or free text
 * for visitors, on every stream and endpoint). No runner work, nothing paid: the live config only switches the rules.
 */

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const LIVE = { PROVIDER_MODE: 'live', LLM_PROVIDER: 'claude-cli', QA_PROVIDER: 'claude-cli', COST_CONFIRM: 'auto' };
const brief = { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' };

async function listen(app: Harness['app']): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

async function setup(over: Record<string, string>) {
  h = await harness(over, { startRunner: false });
  const site = await login(h.app);
  const admin = await adminLogin(h.app, site);
  const call = async (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await h!.app.inject({ method, url, headers: method === 'GET' ? { cookie } : { ...JSON_HEADERS, cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, text: res.body, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const created = await call(site, 'POST', '/api/episodes', brief);
  expect(created.status).toBe(201);
  const id = created.body.episode.id as string;
  // A generating film with one failed shot whose VIDEO step failed after a submit with an unknown outcome.
  const spec = loadFixtureScreenplay(60).chunks[0]!.shots[0]!;
  const chunk = createChunk(h.db, { episodeId: id, idx: 0, act: null });
  const shot = createShot(h.db, { episodeId: id, chunkId: chunk.id, idx: 1000, spec });
  const step = createStep(h.db, { episodeId: id, shotId: shot.id, step: 'VIDEO', attempt: 0, inputHash: 'h', provider: 'x', estCredits: 240, estUsdMicros: 0 });
  applyStepEvent(h.db, step.id, 'START');
  applyStepEvent(h.db, step.id, 'FAIL', { error: 'unknown', outputMeta: { errorCode: 'mcp_submit_unknown', mcpSubmitPending: 0, cycle: 0 } });
  applyShotEvent(h.db, shot.id, 'FAIL', { error: 'Magnific: insufficient credits (balance 12345)' });
  return { site, admin, call, id, shotId: shot.id, stepId: step.id };
}

describe('item 2: a visitor shot Retry never re-buys while paid generation is on', () => {
  it('live: the site route answers 403 admin_only and re-arms nothing; the watch data says no retry; the admin route works', async () => {
    const { site, admin, call, id, shotId, stepId } = await setup(LIVE);
    for (let i = 0; i < 3; i++) {
      const r = await call(site, 'POST', `/api/shots/${shotId}/retry`);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('admin_only');
    }
    expect(getShot(h!.db, shotId)!.status).toBe('FAILED');
    expect(getStep(h!.db, stepId)!.status).toBe('FAILED');
    expect(getStep(h!.db, stepId)!.outputMeta?.cycle).toBe(0); // no new cycle = no new paid submit
    expect((await call(site, 'GET', `/api/episodes/${id}`)).body.shotRetry).toBe(false);
    const a = await call(admin, 'POST', `/api/admin/shots/${shotId}/retry`);
    expect(a.status).toBe(200);
    expect(getStep(h!.db, stepId)!.outputMeta?.cycle).toBe(1);
  });

  it('mock: retry stays free for visitors', async () => {
    const { site, call, id, shotId } = await setup({});
    expect((await call(site, 'GET', `/api/episodes/${id}`)).body.shotRetry).toBe(true);
    expect((await call(site, 'POST', `/api/shots/${shotId}/retry`)).status).toBe(200);
  });
});

describe('item 5: visitors never see credit numbers or free-text details', () => {
  const SENTINEL = ['777001', '777002', '777003', '777004', '777005'];
  // Sentinel numbers, and the free-text phrases of a pause reason or a Magnific error (codes like budget_credits are fine).
  const leaks = (text: string) => SENTINEL.filter((n) => text.includes(n)).concat(/cap of|would be crossed|insufficient|\d\s*credits/i.test(text) ? ['free text'] : []);

  it('every event type on both site streams (replay and live) and every visitor endpoint; the admin stream keeps them', async () => {
    const { site, admin, call, id } = await setup(LIVE);
    const db = h!.db;
    updateEpisode(db, id, { spentCredits: 777001, estCredits: 777002 });
    const write = () => {
      for (const type of EVENT_TYPES) {
        insertEvent(db, {
          episodeId: id,
          type,
          payload: {
            id,
            from: 'GENERATING',
            to: 'PAUSED_BUDGET',
            event: 'PAUSE_BUDGET',
            pauseCode: 'budget_credits',
            pauseReason: 'The cap of 777003 credits would be crossed (777004 credits committed).',
            error: 'Magnific: insufficient credits (777005).',
            errorCode: 'Not a code: 777005 credits',
            warning: 'qa: 777003 credits',
            estCredits: 777002,
            spentCredits: 777001,
            spentToday: 777004,
            credits: 777005,
            done: 1,
            total: 1,
            availableMs: 1000,
            paused: false,
          },
        });
      }
      // A real budget pause too (episodes.ts writes pauseReason into the event).
      if (getEpisode(db, id)!.status === 'PAUSED_BUDGET') applyEpisodeEvent(db, id, 'RESUME');
      applyEpisodeEvent(db, id, 'PAUSE_BUDGET', { pauseReason: 'The cap of 777003 credits would be crossed.', pauseCode: 'budget_credits' });
    };
    const base = await listen(h!.app);
    write(); // replay path
    const lobby = sseClient(`${base}/api/events?after=0`, { cookie: site });
    const film = sseClient(`${base}/api/episodes/${id}/events?after=0`, { cookie: site });
    const adm = sseClient(`${base}/api/admin/events?after=0`, { cookie: admin });
    await waitFor(() => film.events.length > 0 && adm.events.length > 0);
    write(); // live path
    await waitFor(() => film.events.filter((e) => e.event === 'episode.status').length >= 4);
    await new Promise((r) => setTimeout(r, 100));
    for (const s of [lobby, film]) {
      expect(s.events.length).toBeGreaterThan(0);
      for (const e of s.events) expect(leaks(JSON.stringify(e.data)), `${e.event} ${JSON.stringify(e.data)}`).toEqual([]);
      // Codes still arrive (the UI translates them).
      expect(s.events.some((e) => e.event === 'episode.status' && e.data.payload.pauseCode === 'budget_credits')).toBe(true);
      for (const t of ['cost.updated', 'step.status', 'log', 'health.changed']) expect(s.events.some((e) => e.event === t), t).toBe(false);
    }
    // The admin keeps every number.
    expect(adm.events.some((e) => JSON.stringify(e.data).includes('777003'))).toBe(true);
    await Promise.all([lobby.close(), film.close(), adm.close()]);
    // Visitor REST answers carry no number and no free text either.
    for (const url of ['/api/episodes', `/api/episodes/${id}`, '/api/config', '/api/create-quota']) {
      const r = await call(site, 'GET', url);
      expect(r.status, url).toBe(200);
      expect(leaks(r.text), url).toEqual([]);
    }
    // ...while the admin's production view has them.
    expect((await call(admin, 'GET', `/api/admin/episodes/${id}`)).text).toContain('777001');
  });
});
