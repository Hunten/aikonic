import { describe, expect, it } from 'vitest';
import { motionPrompt, MOTION_CONSISTENCY } from '../src/providers/magnific-mcp/tools';
import { CONTINUITY_RULES, systemPrompt } from '../src/screenplay/prompts';
import { trailerPrompt, trailerSystemPrompt } from '../src/screenplay/trailer';
import type { ShotSpec } from '../src/screenplay/schema';

/**
 * The first real film (2026-12-12): a character took his glasses off, scratched his nose, then two pairs of glasses
 * appeared. Hard rules for the screenplay and a consistency sentence on every video motion prompt.
 */
const brief = { prompt: 'Elfii intră în grevă', genre: 'comedy', visualStyle: 'cinematic', targetSec: 60, language: 'ro', aspect: '16:9' } as const;

describe('continuity rules (props, faces, one action)', () => {
  it('the screenplay prompts (trailer and long form) carry the hard rules', () => {
    for (const p of [trailerSystemPrompt(brief as never, []), systemPrompt({ ...brief, targetSec: 600 } as never)]) {
      expect(p).toContain(CONTINUITY_RULES);
    }
    expect(CONTINUITY_RULES).toMatch(/ONE simple action per shot/);
    expect(CONTINUITY_RULES).toMatch(/glasses, hats, masks, jewellery/);
    expect(CONTINUITY_RULES).toMatch(/never put on or take off/);
    expect(CONTINUITY_RULES).toMatch(/Hands stay away from the face/);
    expect(CONTINUITY_RULES).toMatch(/same clothes and accessories in every shot/);
    expect(CONTINUITY_RULES).toMatch(/Nothing appears, disappears/);
    // The fake claude recognises the trailer call by this prefix: it must stay.
    expect(trailerPrompt(brief as never).startsWith('Write the whole trailer')).toBe(true);
    expect(trailerPrompt(brief as never)).toMatch(/one simple action per shot/);
  });

  it('every video motion prompt ends with the consistency sentence (silent, narration, dialogue)', () => {
    const base = { id: 's', durationSec: 6, sceneLocation: 'workshop', characters: ['c1'], startFramePrompt: 'x', dialogue: [] };
    const shots = [
      { ...base, kind: 'silent', videoMotionPrompt: 'Slow push-in on the frozen conveyor belt' },
      { ...base, kind: 'narration', narration: 'Era 23 decembrie.', videoMotionPrompt: 'The old man looks up.' },
      { ...base, kind: 'dialogue', dialogue: [{ characterId: 'c1', line: 'Nu e grevă.' }], videoMotionPrompt: 'Locked camera.' },
    ] as ShotSpec[];
    for (const s of shots) {
      const p = motionPrompt(s);
      expect(p.startsWith(s.videoMotionPrompt)).toBe(true);
      expect(p.endsWith(MOTION_CONSISTENCY)).toBe(true);
      expect(p).not.toMatch(/\.\./);
    }
    expect(MOTION_CONSISTENCY).toMatch(/hands stay away from the face/);
    expect(MOTION_CONSISTENCY).toMatch(/glasses, hats, masks or jewellery/);
  });
});
