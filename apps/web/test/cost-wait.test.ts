import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cancelTokenFor, forgetCancelToken, rememberCancelToken } from '../src/lib/cancelWait';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { canCancelWait, waitingKey } from '../src/lib/waiting';

/** Owner correction 2026-12-12: honest waiting texts + cancel while waiting for approval. */
function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

describe('waiting texts', () => {
  it('only GENERATING talks about seconds ready; approval says approval', () => {
    expect(waitingKey('AWAITING_COST_CONFIRM')).toBe('wait.approval');
    expect(waitingKey('PAUSED_USER', 'AWAITING_COST_CONFIRM')).toBe('wait.approval');
    expect(waitingKey('QUEUED')).toBe('wait.queued');
    expect(waitingKey('SCRIPTING')).toBe('wait.scripting');
    expect(waitingKey('GENERATING')).toBe('episode.notPlayable');
    expect(waitingKey('CANCELLED')).toBe('wait.cancelled');
    expect(waitingKey('FAILED')).toBe('wait.failed');
    expect(en['wait.approval']).not.toMatch(/Playback starts/);
    expect(en['status.AWAITING_COST_CONFIRM']).toBe('Waiting for approval');
    for (const k of ['wait.queued', 'wait.scripting', 'wait.approval', 'wait.cancel', 'wait.cancelling', 'wait.cancelled', 'wait.failed', 'fail.cost_confirm_timeout', 'error.not_owner'] as const) {
      expect(en[k]).toBeTruthy();
      expect(ro[k]).toBeTruthy();
    }
  });

  it('the watch page uses them and offers Cancel only while waiting, with a token', () => {
    const watch = readFileSync(join(__dirname, '../src/pages/Watch.tsx'), 'utf8');
    expect(watch).toContain('waitingKey(');
    expect(watch).toContain("t('wait.cancel')");
    expect(watch).toContain('/cancel`');
    expect(canCancelWait('AWAITING_COST_CONFIRM', 'a'.repeat(40))).toBe(true);
    expect(canCancelWait('AWAITING_COST_CONFIRM', null)).toBe(false);
    expect(canCancelWait('GENERATING', 'a'.repeat(40))).toBe(false);
    expect(canCancelWait('QUEUED', 'a'.repeat(40))).toBe(false);
  });
});

describe('cancel token storage', () => {
  it('keeps a valid token per episode; ignores an older server answer without one', () => {
    const s = memStore();
    rememberCancelToken({ episode: { id: 'e1' } }, s);
    expect(cancelTokenFor('e1', s)).toBeNull();
    rememberCancelToken({ episode: { id: 'e1' }, cancelToken: 'not-hex' }, s);
    expect(cancelTokenFor('e1', s)).toBeNull();
    rememberCancelToken({ episode: { id: 'e1' }, cancelToken: 'ab'.repeat(20) }, s);
    expect(cancelTokenFor('e1', s)).toBe('ab'.repeat(20));
    expect(cancelTokenFor('e2', s)).toBeNull();
    forgetCancelToken('e1', s);
    expect(cancelTokenFor('e1', s)).toBeNull();
    expect(() => rememberCancelToken(null, null)).not.toThrow();
    expect(cancelTokenFor('e1', null)).toBeNull();
  });
});
