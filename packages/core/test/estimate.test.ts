import { describe, expect, it } from 'vitest';
import { estimate, stepEstimate } from '../src/cost/estimate';
import { qualityProfileFromEnv } from '../src/quality';
import { loadFixtureScreenplay } from '../src/screenplay/fixtures';
import { testEnv } from './helpers';

describe('cost estimate', () => {
  const q = qualityProfileFromEnv(testEnv());

  it('worst case includes lip-sync re-runs on QA retries (free profile: worst > total)', () => {
    const e = estimate(loadFixtureScreenplay(60), q);
    const lip = e.lines.find((l) => l.step === 'LIPSYNC')!;
    expect(lip.credits).toBe(110);
    expect(e.total.credits).toBe(110);
    expect(e.worstCase.credits).toBe(330);
    const ten = estimate(loadFixtureScreenplay(600), q);
    expect(ten.worstCase.credits).toBe(3 * ten.lines.find((l) => l.step === 'LIPSYNC')!.credits);
  });

  it('paid profile: worst case = total + 2 x (images + video + lip-sync)', () => {
    const paid = { ...q, relax: false, profile: 'paid-1080p' as const, videoResolution: '1080p' as const };
    const e = estimate(loadFixtureScreenplay(60), paid);
    const rep = e.lines.filter((l) => ['START_FRAME', 'END_FRAME', 'VIDEO', 'LIPSYNC'].includes(l.step)).reduce((t, l) => t + l.credits, 0);
    expect(e.worstCase.credits).toBe(e.total.credits + 2 * rep);
  });

  it('per-step estimates add up to the episode total', () => {
    const sp = loadFixtureScreenplay(60);
    const shots = sp.chunks.flatMap((c) => c.shots);
    let credits = sp.characters.length * stepEstimate('REF_IMAGE', null, q).credits;
    let usd = 0;
    for (const s of shots) {
      for (const st of ['START_FRAME', 'END_FRAME', 'VIDEO', 'VOICE', 'LIPSYNC'] as const) {
        const c = stepEstimate(st, s, q);
        credits += c.credits;
        usd += c.usdMicros;
      }
    }
    const e = estimate(sp, q);
    expect(credits).toBe(e.total.credits);
    expect(usd).toBe(e.total.usdMicros);
  });
});
