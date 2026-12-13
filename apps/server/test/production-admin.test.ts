import { afterEach, describe, expect, it } from 'vitest';
import { adminLogin, harness, JSON_HEADERS, login, waitFor, type Harness } from './helpers';

/**
 * Owner requirement 2026-12-12 item 4: the production page (screenplay, shots/steps, estimate, controls) is admin-only.
 * A site session reads only what the watch page needs.
 */
let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
const brief = { prompt: 'A lighthouse keeper finds a letter from the future', genre: 'drama', visualStyle: 'neo-noir', targetSec: 60, language: 'en', aspect: '16:9' };
const COST_KEYS = ['estCredits', 'estUsdMicros', 'spentCredits', 'spentUsdMicros', 'costConfirmedAt', 'qualityProfile', 'pauseReason', 'error'];

describe('production data is admin-only', () => {
  it('site session: production routes 401, slim detail and list without shots, steps, estimate or cost', async () => {
    h = await harness();
    const site = await login(h.app);
    const both = await adminLogin(h.app, site);
    const created = await h.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie: site }, payload: brief });
    expect(created.statusCode).toBe(201);
    const id = created.json().episode.id as string;
    await waitFor(async () => (await h!.app.inject({ method: 'GET', url: `/api/episodes/${id}`, headers: { cookie: site } })).json().episode.status === 'AWAITING_COST_CONFIRM');

    // Production GETs: 401 for the site session, 200 for the admin.
    for (const tail of ['', '/screenplay', '/estimate']) {
      expect((await h.app.inject({ method: 'GET', url: `/api/admin/episodes/${id}${tail}`, headers: { cookie: site } })).statusCode, tail).toBe(401);
      expect((await h.app.inject({ method: 'GET', url: `/api/admin/episodes/${id}${tail}`, headers: { cookie: both } })).statusCode, tail).toBe(200);
      // The old site paths are gone (404), never data.
      if (tail) expect((await h.app.inject({ method: 'GET', url: `/api/episodes/${id}${tail}`, headers: { cookie: site } })).statusCode, tail).toBe(404);
    }
    // Production controls: 401 for the site session; the old site paths are gone.
    for (const name of ['pause', 'resume', 'cancel', 'retry', 'confirm-cost']) {
      expect((await h.app.inject({ method: 'POST', url: `/api/admin/episodes/${id}/${name}`, headers: { ...JSON_HEADERS, cookie: site }, payload: { acknowledged: true } })).statusCode, name).toBe(401);
      // `cancel` exists on the site path since 2026-12-12 but only for the creating session's token (cost-wait.test.ts): 403 here.
      expect((await h.app.inject({ method: 'POST', url: `/api/episodes/${id}/${name}`, headers: { ...JSON_HEADERS, cookie: site }, payload: { acknowledged: true } })).statusCode, name).toBe(name === 'cancel' ? 403 : 404);
    }
    expect((await h.app.inject({ method: 'DELETE', url: `/api/admin/episodes/${id}`, headers: { ...JSON_HEADERS, cookie: site } })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'DELETE', url: `/api/episodes/${id}`, headers: { ...JSON_HEADERS, cookie: site } })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/episodes', headers: { cookie: site } })).statusCode).toBe(401);

    // Slim detail: what the watch page needs, nothing else.
    const slim = (await h.app.inject({ method: 'GET', url: `/api/episodes/${id}`, headers: { cookie: site } })).json();
    // `captions` (2026-12-12): spoken words and times only (card-captions.test.ts checks the cue shape).
    expect(Object.keys(slim).sort()).toEqual(['blocked', 'captions', 'episode', 'lastEventId', 'media', 'shotRetry']);
    expect(slim.captions).toEqual([]);
    expect(slim.episode).toMatchObject({ id, status: 'AWAITING_COST_CONFIRM', playable: false, aspect: '16:9', targetSec: 60 });
    for (const k of COST_KEYS) expect(slim.episode, k).not.toHaveProperty(k);
    expect(Object.keys(slim.media).sort()).toEqual(['availableMs', 'ended', 'expectedMs', 'segments', 'thresholdMs']);
    expect(JSON.stringify(slim)).not.toMatch(/startFramePrompt|videoMotionPrompt|sceneLocation|"steps"|"chunks"|"shots"|"llm"/);
    expect(slim.blocked).toBeNull();

    // Slim list.
    const list = (await h.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie: site } })).json();
    for (const k of COST_KEYS) expect(list.episodes[0], k).not.toHaveProperty(k);
    expect(list.episodes[0]).toMatchObject({ id, shotsTotal: expect.any(Number) });

    // The admin still sees the whole production view.
    const full = (await h.app.inject({ method: 'GET', url: `/api/admin/episodes/${id}`, headers: { cookie: both } })).json();
    expect(full.shots.length).toBeGreaterThan(0);
    expect(full.episode).toHaveProperty('estCredits');
    const fullList = (await h.app.inject({ method: 'GET', url: '/api/admin/episodes', headers: { cookie: both } })).json();
    expect(fullList.episodes[0]).toHaveProperty('estCredits');
  });
});
