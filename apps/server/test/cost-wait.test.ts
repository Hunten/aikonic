import { afterEach, describe, expect, it } from 'vitest';
import { getEpisode } from '@serial/core/db/repos/episodes';
import { harness, JSON_HEADERS, login, waitFor, type Harness } from './helpers';

/** Owner correction 2026-12-12: cost confirmation never strands a film; the creating session may cancel while it waits. */
let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
const brief = { prompt: 'A lighthouse keeper finds a letter from the future', genre: 'drama', visualStyle: 'neo-noir', targetSec: 60, language: 'en', aspect: '16:9' };

async function create(cookie: string) {
  const res = await h!.app.inject({ method: 'POST', url: '/api/episodes', headers: { ...JSON_HEADERS, cookie }, payload: brief });
  expect(res.statusCode).toBe(201);
  return res.json() as { episode: { id: string }; cancelToken: string };
}
const status = (id: string) => getEpisode(h!.db, id)!.status;

describe('cost confirmation', () => {
  it('mock (COST_CONFIRM=auto): a film created from the site goes on by itself to a playable result', async () => {
    h = await harness({ COST_CONFIRM: 'auto' });
    const cookie = await login(h.app);
    const { episode } = await create(cookie);
    await waitFor(() => getEpisode(h!.db, episode.id)!.costConfirmedAt !== null, 20_000);
    await waitFor(() => getEpisode(h!.db, episode.id)!.playable, 20_000);
    const ep = getEpisode(h.db, episode.id)!;
    expect(ep.estCredits).not.toBeNull();
    // The slim site view still hides the estimate.
    const site = (await h.app.inject({ method: 'GET', url: `/api/episodes/${episode.id}`, headers: { cookie } })).json();
    expect(site.episode.estCredits).toBeUndefined();
    expect(site.episode.costConfirmedAt).toBeUndefined();
  });

  it('gate on: only the creating session, with its token, can cancel, and only while waiting', async () => {
    h = await harness({ COST_CONFIRM: 'always' });
    const owner = await login(h.app);
    const other = await login(h.app);
    const { episode, cancelToken } = await create(owner);
    expect(cancelToken).toMatch(/^[0-9a-f]{40}$/);
    const url = `/api/episodes/${episode.id}/cancel`;

    // Not waiting yet (queued/scripting): 409 at most, never cancelled.
    await waitFor(() => status(episode.id) === 'AWAITING_COST_CONFIRM', 20_000);

    const noOrigin = await h.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', host: 'localhost:3000', cookie: owner }, payload: { token: cancelToken } });
    expect(noOrigin.statusCode).toBe(403);
    const noCookie = await h.app.inject({ method: 'POST', url, headers: JSON_HEADERS, payload: { token: cancelToken } });
    expect(noCookie.statusCode).toBe(401);
    const otherSession = await h.app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, cookie: other }, payload: { token: cancelToken } });
    expect(otherSession.statusCode).toBe(403);
    expect(otherSession.json().error.code).toBe('not_owner');
    const badToken = await h.app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, cookie: owner }, payload: { token: '0'.repeat(40) } });
    expect(badToken.statusCode).toBe(403);
    const noToken = await h.app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, cookie: owner }, payload: {} });
    expect(noToken.statusCode).toBe(403);
    expect(status(episode.id)).toBe('AWAITING_COST_CONFIRM');

    const ok = await h.app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, cookie: owner }, payload: { token: cancelToken } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().episode.status).toBe('CANCELLED');
    expect(ok.json().episode.estCredits).toBeUndefined();
    const again = await h.app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, cookie: owner }, payload: { token: cancelToken } });
    expect(again.statusCode).toBe(409);
  });

  it('gate on: a token cannot cancel a film that is not waiting for approval', async () => {
    h = await harness({ COST_CONFIRM: 'always' }, { startRunner: false });
    const owner = await login(h.app);
    const { episode, cancelToken } = await create(owner);
    const res = await h.app.inject({ method: 'POST', url: `/api/episodes/${episode.id}/cancel`, headers: { ...JSON_HEADERS, cookie: owner }, payload: { token: cancelToken } });
    expect(res.statusCode).toBe(409);
    expect(status(episode.id)).toBe('QUEUED');
  });
});
