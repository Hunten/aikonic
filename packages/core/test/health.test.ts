import { describe, expect, it } from 'vitest';
import { claudeEnv, configCheck, diskCheck, interpretClaudeAuth, lockCheck, runHealthChecks, type CommandRunner } from '../src/health/checks';
import { tempDir, testEnv } from './helpers';
import { writeFileSync } from 'node:fs';
import { lockPath } from '../src/runner/lock';

const NOW = new Date('2026-12-12T12:00:00Z');
const okRunner = (auth: { code: number; stdout: string }): CommandRunner => async (bin, args) =>
  args.includes('auth') ? { ...auth, stderr: '' } : { code: 0, stdout: `${bin} version 9`, stderr: '' };

describe('health checks', () => {
  it('missing binary -> fail', async () => {
    const t = tempDir();
    const run: CommandRunner = async (bin) =>
      bin === 'ffmpeg' ? { code: null, stdout: '', stderr: '', error: 'spawn ffmpeg ENOENT' } : { code: 0, stdout: '{"loggedIn":true}', stderr: '' };
    const checks = await runHealthChecks({ env: testEnv(), dataDir: t.dir, run, now: NOW, freeBytes: 50 * 1024 ** 3 });
    expect(checks.find((c) => c.id === 'ffmpeg')).toMatchObject({ status: 'fail', detail: expect.stringContaining('ENOENT') });
    expect(checks.find((c) => c.id === 'ffprobe')?.status).toBe('ok');
    t.cleanup();
  });

  it('logged-out JSON -> fail', () => {
    expect(interpretClaudeAuth({ code: 1, stdout: '{"loggedIn":false}', stderr: '' }, NOW).status).toBe('fail');
    expect(interpretClaudeAuth({ code: 0, stdout: '{"loggedIn":false}', stderr: '' }, NOW).status).toBe('fail');
    expect(interpretClaudeAuth({ code: null, stdout: '', stderr: '', error: 'timeout' }, NOW).status).toBe('fail');
  });

  it('expiry in 2 days -> warn; in 10 days -> ok; past -> fail', () => {
    const at = (d: number) => JSON.stringify({ loggedIn: true, loginExpiresAt: new Date(NOW.getTime() + d * 86_400_000).toISOString() });
    expect(interpretClaudeAuth({ code: 0, stdout: at(2), stderr: '' }, NOW).status).toBe('warn');
    expect(interpretClaudeAuth({ code: 0, stdout: at(10), stderr: '' }, NOW).status).toBe('ok');
    expect(interpretClaudeAuth({ code: 0, stdout: at(-1), stderr: '' }, NOW).status).toBe('fail');
    expect(interpretClaudeAuth({ code: 0, stdout: '{"loggedIn":true}', stderr: '' }, NOW).status).toBe('ok');
  });

  it('disk thresholds: < 2 GB fail, < 10 GB warn', () => {
    expect(diskCheck('/', 1 * 1024 ** 3).status).toBe('fail');
    expect(diskCheck('/', 5 * 1024 ** 3).status).toBe('warn');
    expect(diskCheck('/', 50 * 1024 ** 3).status).toBe('ok');
  });

  it('claude subprocess env is an allowlist without API keys; the advisor is always disabled by the app', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-pass';
    process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '0'; // a parent value never wins over the app's own
    const e = claudeEnv(testEnv({ CLAUDE_RUNTIME_CONFIG_DIR: '/x/cfg' }));
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
    expect(Object.keys(e).sort()).toEqual(expect.arrayContaining(['CLAUDE_CONFIG_DIR', 'PATH', 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL']));
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe('1');
    expect(Object.keys(e).every((k) => ['HOME', 'PATH', 'USER', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL'].includes(k))).toBe(true);
    expect(claudeEnv(testEnv()).CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe('1');
  });

  it('runs claude only with --version and auth status --json; Chrome is skipped; config issues fail', async () => {
    const t = tempDir();
    const calls: string[] = [];
    const run: CommandRunner = async (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`);
      return okRunner({ code: 0, stdout: '{"loggedIn":true}' })(bin, args, { env: {}, timeoutMs: 1 });
    };
    // The injected runner never spawns; the bin name only labels the recorded calls.
    const checks = await runHealthChecks({ env: testEnv({ CLAUDE_CLI_BIN: 'claude' }), dataDir: t.dir, run, now: NOW, envIssues: ['APP_PASSWORD is required'] });
    expect(calls.filter((c) => c.startsWith('claude')).sort()).toEqual(['claude --version', 'claude auth status --json']);
    expect(calls.some((c) => c.includes(' -p') || c.includes('--chrome'))).toBe(false);
    expect(checks.find((c) => c.id === 'claude-chrome')?.status).toBe('skipped');
    expect(checks.find((c) => c.id === 'config')?.status).toBe('fail');
    expect(configCheck(['APP_PASSWORD is required'], ['APP_PASSWORD']).status).toBe('warn');
    expect(configCheck(['APP_PASSWORD must be at least 12 characters'], []).status).toBe('fail');
    expect(configCheck([], []).status).toBe('ok');
    expect(checks.find((c) => c.id === 'data-dir')?.status).toBe('ok');
    t.cleanup();
  });

  it('lock check reports a stale lock as warn', () => {
    const t = tempDir();
    expect(lockCheck(t.dir).status).toBe('ok');
    writeFileSync(lockPath(t.dir), JSON.stringify({ pid: 999999, startedAt: 'x' }));
    expect(lockCheck(t.dir).status).toBe('warn');
    t.cleanup();
  });
});

describe('auth status parsing', () => {
  it('exit 0 without an explicit loggedIn:true (e.g. a wrong binary) is not a login', () => {
    expect(interpretClaudeAuth({ code: 0, stdout: '', stderr: '' }).status).toBe('fail');
    expect(interpretClaudeAuth({ code: 0, stdout: 'hello', stderr: '' }).status).toBe('fail');
  });
});
