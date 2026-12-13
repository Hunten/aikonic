import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db/client';
import { migrate } from '../src/db/migrate';
import { loadEnv, type Env } from '../src/env';
import { qualityProfileFromEnv } from '../src/quality';

export function tempDir(prefix = 'serial-test-'): { dir: string; cleanup(): void } {
  const base = process.env.SERIAL_TEST_TMP ?? tmpdir();
  const dir = mkdtempSync(join(base, prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testEnv(over: Record<string, string> = {}): Env {
  return loadEnv({ APP_PASSWORD: 'test-password-123', ADMIN_PASSWORD: 'admin-password-456', SESSION_SECRET: 'b'.repeat(64), PROVIDER_MODE: 'mock', COST_CONFIRM: 'always', MOCK_STEP_MS: '10', CLAUDE_CLI_BIN: process.env.CLAUDE_CLI_BIN ?? '/nonexistent/claude', ...over });
}

export function openTestDb(dataDir: string): Db {
  const db = openDb(join(dataDir, 'app.db'));
  migrate(db);
  return db;
}

export function sampleEpisodeInput(env: Env, targetSec = 60) {
  return {
    prompt: 'Un tramvai care merge în trecut',
    genre: 'sci-fi',
    visualStyle: 'cinematic-35mm',
    language: 'ro',
    aspect: '16:9' as const,
    targetSec,
    qualityProfile: qualityProfileFromEnv(env),
  };
}
