import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '@serial/core/db/client';
import { migrate } from '@serial/core/db/migrate';
import { loadEnv, type Env } from '@serial/core/env';
import type { CommandRunner } from '@serial/core/health/checks';
import { createMockExecutor } from '@serial/core/providers/mock/executor';
import type { StepExecutor } from '@serial/core/providers/registry';
import type { LLMProvider } from '@serial/core/providers/types';
import { Runner } from '@serial/core/runner/runner';
import { buildApp } from '../src/app';

export const PASSWORD = 'test-password-123';
export const ADMIN_PASSWORD = 'admin-password-456';
export const ORIGIN = 'http://localhost:3000';
export const JSON_HEADERS = { 'content-type': 'application/json', origin: ORIGIN, host: 'localhost:3000' };

export type Harness = {
  app: FastifyInstance;
  db: Db;
  env: Env;
  runner: Runner;
  dataDir: string;
  logs: string[];
  routes: { method: string; url: string }[];
  close(): Promise<void>;
};

export const fakeHealthRunner: CommandRunner = async (bin, args) => {
  if (args.includes('auth')) {
    return { code: 0, stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: '2099-01-01T00:00:00Z' }), stderr: '' };
  }
  return { code: 0, stdout: `${bin} version 1.0`, stderr: '' };
};

export async function harness(
  over: Record<string, string> = {},
  opts: { startRunner?: boolean; executor?: (env: Env) => StepExecutor; surpriseLlm?: LLMProvider | null } = {},
): Promise<Harness> {
  const base = process.env.SERIAL_TEST_TMP ?? tmpdir();
  const dataDir = mkdtempSync(join(base, 'serial-srv-'));
  const env = loadEnv({
    APP_PASSWORD: PASSWORD,
    ADMIN_PASSWORD,
    SESSION_SECRET: 'c'.repeat(64),
    PROVIDER_MODE: 'mock',
    MOCK_STEP_MS: '2',
    CLAUDE_CLI_BIN: process.env.CLAUDE_CLI_BIN ?? '/nonexistent/claude',
    CONCURRENCY_AUDIO: '4',
    CONCURRENCY_IMAGES: '4',
    CONCURRENCY_VIDEOS: '4',
    // Creation limits (L1) are tested in creation-limits.test.ts; other tests create freely.
    CREATE_LIMIT_PER_SESSION_HOUR: '1000',
    CREATE_LIMIT_PER_HOUR: '1000',
    CREATE_LIMIT_PER_DAY: '1000',
    // The cost gate stays on in the older tests (they confirm by hand); cost-wait.test.ts covers COST_CONFIRM=auto.
    COST_CONFIRM: 'always',
    // The generation switch (default false) is tested in generation-switch.test.ts; other tests create episodes.
    GENERATION_ENABLED: 'true',
    ...over,
  });
  const db = openDb(join(dataDir, 'app.db'));
  migrate(db);
  const executor = opts.executor ? opts.executor(env) : createMockExecutor(env.MOCK_STEP_MS);
  const runner = new Runner({ db, env, dataDir, executor, intervalMs: 50 });
  if (opts.startRunner !== false) runner.start();
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(chunk.toString());
      cb();
    },
  });
  const { app, routes } = await buildApp({
    env,
    db,
    runner,
    dataDir,
    logger: { level: 'trace', stream },
    healthRunner: fakeHealthRunner,
    heartbeatMs: 200,
    ...(opts.surpriseLlm !== undefined ? { surpriseLlm: opts.surpriseLlm } : {}),
  });
  return {
    app,
    db,
    env,
    runner,
    dataDir,
    logs,
    routes,
    async close() {
      runner.stop();
      await app.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function login(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: JSON_HEADERS, payload: { password: PASSWORD } });
  if (res.statusCode !== 204) throw new Error(`login failed ${res.statusCode}`);
  const c = res.cookies.find((x) => x.name === 'ss_session');
  if (!c) throw new Error('no cookie');
  return `ss_session=${c.value}`;
}

/** Admin login on top of a site session; returns both cookies as one Cookie header value. */
export async function adminLogin(app: FastifyInstance, siteCookie: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    headers: { ...JSON_HEADERS, cookie: siteCookie },
    payload: { password: ADMIN_PASSWORD },
  });
  if (res.statusCode !== 204) throw new Error(`admin login failed ${res.statusCode}`);
  const c = res.cookies.find((x) => x.name === 'ss_admin');
  if (!c) throw new Error('no admin cookie');
  return `${siteCookie}; ss_admin=${c.value}`;
}

export async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
}

export type SseEvent = { id: number; event: string; data: { type: string; payload: Record<string, unknown> } };

/** Minimal SSE client over fetch: collects events until aborted. */
export function sseClient(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const events: SseEvent[] = [];
  let buffer = '';
  const done = (async () => {
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`SSE status ${res.status}`);
      const decoder = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          let id: number | null = null;
          let event = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) id = Number(line.slice(4));
            else if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (id !== null && data) events.push({ id, event, data: JSON.parse(data) });
        }
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') throw e;
    }
  })();
  return {
    events,
    async close() {
      controller.abort();
      await done.catch(() => {});
    },
  };
}
