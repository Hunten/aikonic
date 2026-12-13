import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { adminLogin, harness, JSON_HEADERS, login, sseClient, waitFor, type Harness } from './helpers';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const brief = { prompt: 'Un tramvai care duce pasagerii în trecut', genre: 'sci-fi', visualStyle: 'neo-noir', targetSec: 60, language: 'ro', aspect: '16:9' };

async function setup(over: Record<string, string> = {}, startRunner = true, admin = true) {
  h = await harness(over, { startRunner });
  const site = await login(h.app);
  const cookie = admin ? await adminLogin(h.app, site) : site;
  const api = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
    const res = await h!.app.inject({
      method,
      url,
      headers: method === 'GET' ? { cookie } : { ...JSON_HEADERS, cookie },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  return { h, cookie, api };
}

async function listen(app: Harness['app']): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

describe('episode API', () => {
  it('validates the brief', async () => {
    const { api } = await setup({}, false);
    expect((await api('POST', '/api/episodes', { ...brief, prompt: 'scurt' })).status).toBe(400);
    expect((await api('POST', '/api/episodes', { ...brief, genre: 'western' })).status).toBe(400);
    expect((await api('POST', '/api/episodes', { ...brief, targetSec: 120 })).status).toBe(400);
    expect((await api('POST', '/api/episodes', { ...brief, aspect: '4:3' })).status).toBe(400);
    expect((await api('POST', '/api/episodes', { ...brief, prompt: 'x'.repeat(601) })).status).toBe(400);
    const ok = await api('POST', '/api/episodes', brief);
    expect(ok.status).toBe(201);
    expect(ok.body.episode.status).toBe('QUEUED');
    const cfg = await api('GET', '/api/config');
    expect(cfg.body.genres.length).toBeGreaterThan(0);
    expect(cfg.body.providerMode).toBe('mock');
  });

  it('queue full -> 409 queue_full', async () => {
    const { api } = await setup({ MAX_QUEUE_SIZE: '2' }, false);
    expect((await api('POST', '/api/episodes', brief)).status).toBe(201);
    expect((await api('POST', '/api/episodes', brief)).status).toBe(201);
    const third = await api('POST', '/api/episodes', brief);
    expect(third.status).toBe(409);
    expect(third.body.error.code).toBe('queue_full');
    const list = await api('GET', '/api/episodes');
    expect(list.body.episodes).toHaveLength(2);
    expect(list.body.queue).toHaveLength(2);
  });

  it('create -> SSE delivers episode.status to AWAITING_COST_CONFIRM; confirm -> COMPLETED (with shot retry)', async () => {
    const { h, cookie, api } = await setup();
    const base = await listen(h.app);
    const lobby = sseClient(`${base}/api/events`, { cookie });
    await new Promise((r) => setTimeout(r, 50));
    const created = await api('POST', '/api/episodes', brief);
    const id = created.body.episode.id as string;
    const stream = sseClient(`${base}/api/episodes/${id}/events?after=0`, { cookie });
    const statuses = () => stream.events.filter((e) => e.event === 'episode.status').map((e) => e.data.payload.to);
    await waitFor(() => statuses().includes('AWAITING_COST_CONFIRM'));
    expect(statuses().slice(0, 3)).toEqual(['QUEUED', 'SCRIPTING', 'AWAITING_COST_CONFIRM']);
    expect(lobby.events.some((e) => e.event === 'episode.status' && e.data.payload.to === 'SCRIPTING')).toBe(true);

    // Cost screen data.
    const est = await api('GET', `/api/admin/episodes/${id}/estimate`);
    expect(est.status).toBe(200);
    expect(est.body.estimate.mock).toBe(true);
    expect(est.body.estimate.lines.map((l: { step: string }) => l.step)).toContain('LIPSYNC');
    expect((await api('GET', `/api/admin/episodes/${id}/screenplay`)).body.screenplay.chunks).toHaveLength(1);
    expect((await api('POST', `/api/admin/episodes/${id}/confirm-cost`, {})).status).toBe(400);
    expect((await api('POST', `/api/admin/episodes/${id}/confirm-cost`, { acknowledged: true })).status).toBe(200);

    // The mock failure shows up; retry it.
    await waitFor(async () => (await api('GET', `/api/admin/episodes/${id}`)).body.shots.some((s: { status: string }) => s.status === 'FAILED'));
    const detail = await api('GET', `/api/admin/episodes/${id}`);
    const failed = detail.body.shots.find((s: { status: string }) => s.status === 'FAILED');
    expect(failed.error).toBeTruthy();
    expect((await api('POST', `/api/shots/${detail.body.shots.find((s: { status: string }) => s.status !== 'FAILED').id}/retry`)).status).toBe(409);
    expect((await api('POST', `/api/shots/${failed.id}/retry`)).status).toBe(200);
    await waitFor(() => statuses().includes('COMPLETED'));
    const final = await api('GET', `/api/admin/episodes/${id}`);
    expect(final.body.episode.status).toBe('COMPLETED');
    expect(final.body.episode.playable).toBe(true);
    expect(final.body.shots.every((s: { status: string }) => s.status === 'READY')).toBe(true);
    expect(stream.events.some((e) => e.event === 'shot.status')).toBe(true);
    // Step detail and cost go to the admin stream only (owner requirement 2026-12-12, item 4).
    for (const t of ['step.status', 'cost.updated', 'log']) {
      expect(stream.events.some((e) => e.event === t), t).toBe(false);
      expect(lobby.events.some((e) => e.event === t), t).toBe(false);
    }
    await stream.close();
    await lobby.close();
  });

  it('pause/resume/cancel/retry return 409 on illegal states', async () => {
    const { api } = await setup({}, false);
    const id = (await api('POST', '/api/episodes', brief)).body.episode.id as string;
    expect((await api('POST', `/api/admin/episodes/${id}/resume`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/retry`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/confirm-cost`, { acknowledged: true })).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/pause`)).body.episode.status).toBe('PAUSED_USER');
    expect((await api('POST', `/api/admin/episodes/${id}/pause`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/resume`)).body.episode.status).toBe('QUEUED');
    // Active episodes cannot be deleted.
    expect((await api('DELETE', `/api/admin/episodes/${id}`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/cancel`)).body.episode.status).toBe('CANCELLED');
    expect((await api('POST', `/api/admin/episodes/${id}/cancel`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/pause`)).status).toBe(409);
    expect((await api('POST', `/api/admin/episodes/${id}/retry`)).status).toBe(409);
    expect((await api('GET', `/api/episodes/not-a-uuid`)).status).toBe(404);
    expect((await api('GET', `/api/episodes/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  });

  it('DELETE removes the rows and the episode folder', async () => {
    const { h, api } = await setup();
    const id = (await api('POST', '/api/episodes', brief)).body.episode.id as string;
    await waitFor(async () => (await api('GET', `/api/admin/episodes/${id}`)).body.episode.status === 'AWAITING_COST_CONFIRM');
    const folder = join(h.dataDir, 'episodes', id);
    expect(existsSync(join(folder, 'screenplay.json'))).toBe(true);
    expect((await api('POST', `/api/admin/episodes/${id}/cancel`)).status).toBe(200);
    expect((await api('DELETE', `/api/admin/episodes/${id}`)).status).toBe(204);
    expect(existsSync(folder)).toBe(false);
    expect((await api('GET', `/api/admin/episodes/${id}`)).status).toBe(404);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM shots')?.n).toBe(0);
  });

  it('SSE reconnect with Last-Event-ID replays missed events exactly once', async () => {
    const { h, cookie, api } = await setup({}, false);
    const base = await listen(h.app);
    const id = (await api('POST', '/api/episodes', brief)).body.episode.id as string;
    const first = sseClient(`${base}/api/episodes/${id}/events?after=0`, { cookie });
    await waitFor(() => first.events.length >= 1);
    const lastSeen = first.events[first.events.length - 1]!.id;
    await first.close();
    // Missed while disconnected:
    await api('POST', `/api/admin/episodes/${id}/pause`);
    await api('POST', `/api/admin/episodes/${id}/resume`);
    const second = sseClient(`${base}/api/episodes/${id}/events`, { cookie, 'last-event-id': String(lastSeen) });
    await waitFor(() => second.events.length >= 2);
    // Live event after reconnect:
    await api('POST', `/api/admin/episodes/${id}/pause`);
    await waitFor(() => second.events.length >= 3);
    await new Promise((r) => setTimeout(r, 100));
    const ids = second.events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((x) => x > lastSeen)).toBe(true);
    expect(second.events.map((e) => e.data.payload.to)).toEqual(['PAUSED_USER', 'QUEUED', 'PAUSED_USER']);
    const all = h.db.all<{ id: number }>('SELECT id FROM events WHERE episode_id = ? AND id > ?', id, lastSeen).map((r) => r.id);
    expect(ids).toEqual(all);
    await second.close();
  });

  it('SSE sends heartbeats and noindex; closing the app ends open streams', async () => {
    const { h, cookie } = await setup({}, false);
    const base = await listen(h.app);
    const res = await fetch(`${base}/api/events`, { headers: { cookie } });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(res.headers.get('x-robots-tag')).toMatch(/noindex/);
    const reader = res.body!.getReader();
    let text = '';
    const t0 = Date.now();
    while (!text.includes(': ping') && Date.now() - t0 < 3000) {
      const { value } = await reader.read();
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain(': ping');
    const unauth = await fetch(`${base}/api/events`);
    expect(unauth.status).toBe(401);
    // h.close() in afterEach must not hang with this stream open.
  });

  it('admin: health, global pause/resume, log', async () => {
    const { api } = await setup({}, false, true);
    const health = await api('GET', '/api/admin/health');
    expect(health.status).toBe(200);
    const ids = health.body.checks.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['ffmpeg', 'ffprobe', 'claude-cli', 'claude-auth', 'disk', 'data-dir', 'runner-lock', 'providers', 'claude-chrome']));
    expect(health.body.checks.find((c: { id: string }) => c.id === 'claude-chrome').status).toBe('skipped');
    expect((await api('POST', '/api/admin/runner/pause')).body.runnerPaused).toBe(true);
    expect((await api('GET', '/api/episodes')).body.runnerPaused).toBe(true);
    expect((await api('POST', '/api/admin/runner/resume')).body.runnerPaused).toBe(false);
    const log = await api('GET', '/api/admin/log');
    expect(log.body.events.map((e: { type: string }) => e.type)).toContain('runner.state');
    const usage = await api('GET', '/api/admin/usage');
    expect(usage.body.usage).toEqual([]);
  });
});
