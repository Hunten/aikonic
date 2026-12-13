import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { migrate } from '../src/db/migrate';
import { createChunk, listChunks } from '../src/db/repos/chunks';
import { createEpisode, deleteEpisodeRows, getEpisode, listEpisodes, NEXT_QUEUED_SQL, updateEpisode } from '../src/db/repos/episodes';
import { episodeEventsAfter } from '../src/db/repos/events';
import { getSetting, setSetting } from '../src/db/repos/settings';
import { createShot, listShotsByEpisode, SHOTS_BY_EPISODE_SQL } from '../src/db/repos/shots';
import { countSteps, createStep, findStep } from '../src/db/repos/steps';
import { loadFixtureScreenplay } from '../src/screenplay/fixtures';
import { openTestDb, sampleEpisodeInput, tempDir, testEnv } from './helpers';

let tmp: ReturnType<typeof tempDir>;
let db: Db;
const env = testEnv();

beforeEach(() => {
  tmp = tempDir();
  db = openTestDb(tmp.dir);
});
afterEach(() => {
  db.close();
  tmp.cleanup();
});

describe('migrations', () => {
  it('are idempotent (run twice, one row per migration in schema_migrations)', () => {
    expect(migrate(db)).toEqual([]);
    expect(migrate(db)).toEqual([]);
    const rows = db.all<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
  });

  it('sets the pragmas', () => {
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys).toBe(1);
    expect(db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout).toBe(5000);
  });
});

function seed() {
  const ep = createEpisode(db, sampleEpisodeInput(env));
  const sp = loadFixtureScreenplay(60);
  const chunk = createChunk(db, { episodeId: ep.id, idx: 0, act: 'Hook' });
  const shots = sp.chunks[0]!.shots.map((s, i) => createShot(db, { episodeId: ep.id, chunkId: chunk.id, idx: (i + 1) * 1000, spec: s }));
  createStep(db, { episodeId: ep.id, shotId: null, step: 'SCREENPLAY', attempt: 0, inputHash: 'h' });
  createStep(db, { episodeId: ep.id, shotId: shots[0]!.id, step: 'VIDEO', attempt: 0, inputHash: 'h' });
  return { ep, chunk, shots };
}

describe('repos', () => {
  it('creates an episode as QUEUED with an episode.status event, maps JSON columns', () => {
    const { ep } = seed();
    expect(ep.status).toBe('QUEUED');
    expect(ep.queuePos).toBe(1);
    expect(ep.qualityProfile.profile).toBe('free-720p');
    const evs = episodeEventsAfter(db, ep.id, 0).filter((e) => e.type === 'episode.status');
    expect(evs).toHaveLength(1);
    const sp = loadFixtureScreenplay(60);
    const e2 = updateEpisode(db, ep.id, { styleBible: sp.styleBible, characters: sp.characters });
    expect(e2.characters?.[0]?.id).toBe('ana');
    expect(getEpisode(db, ep.id)?.styleBible?.palette).toBe(sp.styleBible.palette);
  });

  it('lists episodes with shot counts in one query', () => {
    const { ep } = seed();
    const list = listEpisodes(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ep.id, shotsTotal: 8, shotsReady: 0 });
  });

  it('enforces the steps uniqueness key including NULL shot ids', () => {
    const { ep } = seed();
    expect(() => createStep(db, { episodeId: ep.id, shotId: null, step: 'SCREENPLAY', attempt: 0, inputHash: 'x' })).toThrow();
    expect(findStep(db, { episodeId: ep.id, shotId: null, step: 'SCREENPLAY', attempt: 0 })).toBeDefined();
  });

  it('deleting an episode cascades to chunks, shots and steps', () => {
    const { ep } = seed();
    expect(countSteps(db, ep.id)).toBe(2);
    expect(deleteEpisodeRows(db, ep.id)).toBe(true);
    expect(listChunks(db, ep.id)).toHaveLength(0);
    expect(listShotsByEpisode(db, ep.id)).toHaveLength(0);
    expect(countSteps(db, ep.id)).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM shots')?.n).toBe(0);
  });

  it('stores settings', () => {
    setSetting(db, 'runner_paused', '1');
    setSetting(db, 'runner_paused', '0');
    expect(getSetting(db, 'runner_paused')).toBe('0');
  });
});

describe('query plans', () => {
  const plan = (sql: string, ...p: string[]) =>
    db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...p).map((r) => r.detail).join(' | ');

  it('queue query uses episodes_status', () => {
    expect(plan(NEXT_QUEUED_SQL)).toMatch(/USING INDEX episodes_status/);
  });
  it('shots-by-episode query uses shots_episode', () => {
    expect(plan(SHOTS_BY_EPISODE_SQL, 'x')).toMatch(/USING INDEX shots_episode/);
  });
  it('SSE replay uses events_episode', () => {
    expect(plan('SELECT * FROM events WHERE episode_id = ? AND id > ? ORDER BY id', 'x', '0')).toMatch(/events_episode/);
  });
});

import { applyEpisodeEvent } from '../src/db/repos/episodes';
import { applyShotEvent } from '../src/db/repos/shots';
import { IllegalTransition } from '../src/state';

describe('apply*Event (atomic transition + event row)', () => {
  it('pause stores resume_status, resume restores it, each writes one event', () => {
    const { ep } = seed();
    const before = episodeEventsAfter(db, ep.id, 0).length;
    const p = applyEpisodeEvent(db, ep.id, 'PAUSE_USER');
    expect(p).toMatchObject({ status: 'PAUSED_USER', resumeStatus: 'QUEUED' });
    const r = applyEpisodeEvent(db, ep.id, 'RESUME');
    expect(r).toMatchObject({ status: 'QUEUED', resumeStatus: null, queuePos: 1 });
    expect(episodeEventsAfter(db, ep.id, 0).length).toBe(before + 2);
  });

  it('pause/error codes (migration 003) are stored and cleared together with their details', () => {
    const { ep } = seed();
    const p = applyEpisodeEvent(db, ep.id, 'PAUSE_NEEDS_HUMAN', { pauseReason: 'Logged out', pauseCode: 'needs_login' });
    expect(p).toMatchObject({ pauseReason: 'Logged out', pauseCode: 'needs_login' });
    const r = applyEpisodeEvent(db, ep.id, 'RESUME');
    expect(r).toMatchObject({ pauseReason: null, pauseCode: null });
    const f = applyEpisodeEvent(db, ep.id, 'FAIL', { error: 'detail', errorCode: 'screenplay_invalid' });
    expect(f).toMatchObject({ status: 'FAILED', error: 'detail', errorCode: 'screenplay_invalid' });
    const last = episodeEventsAfter(db, ep.id, 0).at(-1)!;
    expect(JSON.parse(last.payload)).toMatchObject({ errorCode: 'screenplay_invalid' });
    const again = applyEpisodeEvent(db, ep.id, 'RETRY');
    expect(again).toMatchObject({ error: null, errorCode: null });
  });

  it('an illegal transition changes nothing and writes no event', () => {
    const { ep, shots } = seed();
    const before = episodeEventsAfter(db, ep.id, 0).length;
    expect(() => applyEpisodeEvent(db, ep.id, 'COMPLETE')).toThrow(IllegalTransition);
    expect(() => applyShotEvent(db, shots[0]!.id, 'RETRY')).toThrow(IllegalTransition);
    expect(getEpisode(db, ep.id)?.status).toBe('QUEUED');
    expect(episodeEventsAfter(db, ep.id, 0).length).toBe(before);
  });

  it('events are published on the bus only after commit', () => {
    const { ep } = seed();
    const seen: number[] = [];
    db.bus.on('event', (e: { id: number }) => seen.push(e.id));
    expect(() =>
      db.tx(() => {
        applyEpisodeEvent(db, ep.id, 'PAUSE_USER');
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(seen).toEqual([]);
    expect(getEpisode(db, ep.id)?.status).toBe('QUEUED');
    applyEpisodeEvent(db, ep.id, 'PAUSE_USER');
    expect(seen).toHaveLength(1);
  });
});

import { countQueued } from '../src/db/repos/episodes';

describe('queue cap', () => {
  it('a paused queued episode still counts against MAX_QUEUE_SIZE', () => {
    const a = createEpisode(db, sampleEpisodeInput(env));
    expect(countQueued(db)).toBe(1);
    applyEpisodeEvent(db, a.id, 'PAUSE_USER');
    expect(countQueued(db)).toBe(1);
  });
});
