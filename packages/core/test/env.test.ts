import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv, loadEnvLenient } from '../src/env';

const base = { APP_PASSWORD: 'test-password-123', ADMIN_PASSWORD: 'admin-password-456', SESSION_SECRET: 'a'.repeat(64) };

describe('loadEnv', () => {
  it('fails with a message naming APP_PASSWORD when it is missing', () => {
    expect(() => loadEnv({ SESSION_SECRET: base.SESSION_SECRET })).toThrow(/APP_PASSWORD/);
    try {
      loadEnv({ SESSION_SECRET: base.SESSION_SECRET });
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      expect((e as EnvError).issues.join(' ')).toContain('APP_PASSWORD');
    }
  });

  it('rejects a short password and a weak session secret', () => {
    expect(() => loadEnv({ ...base, APP_PASSWORD: 'short' })).toThrow(/APP_PASSWORD/);
    expect(() => loadEnv({ ...base, SESSION_SECRET: 'abc' })).toThrow(/SESSION_SECRET/);
  });

  it('requires ADMIN_PASSWORD: present, 12+ characters, different from APP_PASSWORD (ignoring case)', () => {
    const { ADMIN_PASSWORD: _omit, ...noAdmin } = base;
    expect(() => loadEnv(noAdmin)).toThrow(/ADMIN_PASSWORD is required/);
    expect(() => loadEnv({ ...base, ADMIN_PASSWORD: 'short-pw' })).toThrow(/ADMIN_PASSWORD must be at least 12/);
    expect(() => loadEnv({ ...base, ADMIN_PASSWORD: base.APP_PASSWORD })).toThrow(/ADMIN_PASSWORD must be different/);
    expect(() => loadEnv({ ...base, ADMIN_PASSWORD: base.APP_PASSWORD.toUpperCase() })).toThrow(/ADMIN_PASSWORD must be different/);
    expect(loadEnv(base).ADMIN_PASSWORD).toBe('admin-password-456');
  });

  it('rejects VIDEO_END_FRAME=true with 720p', () => {
    expect(() => loadEnv({ ...base, VIDEO_END_FRAME: 'true', VIDEO_RESOLUTION: '720p' })).toThrow(/VIDEO_END_FRAME/);
    expect(() => loadEnv({ ...base, VIDEO_END_FRAME: 'true' })).toThrow(/1080p/);
    expect(loadEnv({ ...base, VIDEO_END_FRAME: 'true', VIDEO_RESOLUTION: '1080p' }).VIDEO_END_FRAME).toBe(true);
  });

  it('forces every provider to mock in mock mode', () => {
    const env = loadEnv({ ...base, PROVIDER_MODE: 'mock', IMAGE_PROVIDER: 'magnific-chrome', LLM_PROVIDER: 'claude-cli' });
    expect(env.providers.image).toBe('mock');
    expect(Object.values(env.providers).every((p) => p === 'mock')).toBe(true);
  });

  it('hybrid keeps LLM/QA, mocks media; live uses each variable', () => {
    const h = loadEnv({ ...base, PROVIDER_MODE: 'hybrid' });
    expect(h.providers).toMatchObject({ llm: 'claude-cli', qa: 'claude-cli', image: 'mock', video: 'mock', voice: 'mock' });
    const l = loadEnv({ ...base, PROVIDER_MODE: 'live' });
    // DECISIONS 2026-12-12: the Magnific MCP pipeline is the live default.
    expect(l.providers).toMatchObject({ image: 'magnific-mcp', video: 'magnific-mcp', voice: 'magnific-mcp', lipsync: 'magnific-mcp', sfx: 'magnific-mcp', music: 'mock' });
    const old = loadEnv({ ...base, PROVIDER_MODE: 'live', IMAGE_PROVIDER: 'magnific-chrome', VOICE_PROVIDER: 'gemini' });
    expect(old.providers).toMatchObject({ image: 'magnific-chrome', voice: 'gemini' });
  });

  it('has the documented defaults', () => {
    const env = loadEnv(base);
    expect(env.QUALITY_PROFILE).toBe('free-720p');
    expect(env.VIDEO_END_FRAME).toBe(false);
    expect(env.IMAGE_MODEL).toBe('nano-banana-2');
    expect(env.VIDEO_RESOLUTION).toBe('720p');
    expect(env.PROVIDER_MODE).toBe('mock');
    expect(env.PORT).toBe(3000);
    expect(env.MAX_QUEUE_SIZE).toBe(3);
    expect(env.MAX_CREDITS_PER_EPISODE).toBe(5000);
    expect(env.MAX_CREDITS_PER_DAY).toBe(15000);
    expect(env.SCREENPLAY_MODEL).toBe('sonnet');
    expect(env.MCP_MODEL).toBe('sonnet');
    expect([env.CONCURRENCY_IMAGES, env.CONCURRENCY_VIDEOS, env.CONCURRENCY_AUDIO, env.CONCURRENCY_LIPSYNC]).toEqual([8, 8, 4, 4]);
    expect(env.MAX_USD_PER_EPISODE).toBe(1);
    expect(env.MOCK_STEP_MS).toBe(400);
  });

  it('treats empty values as unset', () => {
    const env = loadEnv({ ...base, PORT: '', ANTHROPIC_API_KEY: '', CLAUDE_RUNTIME_CONFIG_DIR: '' });
    expect(env.PORT).toBe(3000);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('lenient loading reports missing secrets instead of throwing', () => {
    const { env, issues, missing } = loadEnvLenient({});
    expect(issues.join(' ')).toContain('APP_PASSWORD');
    expect(missing).toEqual(['APP_PASSWORD', 'ADMIN_PASSWORD', 'SESSION_SECRET']);
    expect(env.PROVIDER_MODE).toBe('mock');
  });
});

import { readFileSync } from 'node:fs';
import { envSchema } from '../src/env';

describe('.env.example', () => {
  it('lists exactly the variables of the schema, each with a comment line above it', () => {
    const text = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
    const lines = text.split('\n');
    const keys: string[] = [];
    lines.forEach((l, i) => {
      const m = /^([A-Z0-9_]+)=/.exec(l);
      if (!m) return;
      keys.push(m[1]!);
      expect(lines[i - 1]?.startsWith('#'), `comment above ${m[1]}`).toBe(true);
    });
    expect(keys.sort()).toEqual(Object.keys(envSchema.shape).sort());
  });
});
