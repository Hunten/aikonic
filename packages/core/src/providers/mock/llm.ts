import { loadFixtureScreenplay } from '../../screenplay/fixtures';
import type { LLMProvider, LlmRequest, LlmUsage } from '../types';

/**
 * Mock LLM (PLAN-NEXT B6): answers by purpose from the fixture screenplay of the episode length. The answers are
 * the fixture objects themselves (character ids, shot ids and `mockFail` kept), so `normalises` is false and the
 * engine writes a screenplay deep-equal to the fixture. Nothing is recorded in `llm_calls` (no Claude usage).
 */
export class MockLLMProvider implements LLMProvider {
  readonly id = 'mock';
  readonly normalises = false;
  constructor(private readonly targetSec: number) {}

  async generateJson<T>(req: LlmRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    const sp = loadFixtureScreenplay(this.targetSec);
    const usage: LlmUsage = { model: 'mock', durationMs: 0 };
    if (req.purpose === 'screenplay.bible') {
      const data = {
        declined: false,
        crisis: false,
        message: '',
        title: sp.title,
        logline: sp.logline ?? '',
        skeletonId: '',
        styleBible: sp.styleBible,
        characters: sp.characters,
        outline: sp.chunks.map((c) => ({
          act: c.act,
          summary: c.act,
          targetSec: c.shots.reduce((t, s) => t + s.durationSec, 0),
        })),
      };
      return { data: data as T, usage };
    }
    if (req.purpose === 'screenplay.trailer') {
      const data = {
        declined: false,
        crisis: false,
        message: '',
        premise: sp.logline ?? sp.title,
        title: sp.title,
        logline: sp.logline ?? '',
        styleBible: sp.styleBible,
        characters: sp.characters,
        shots: sp.chunks.flatMap((c) => c.shots),
      };
      return { data: data as T, usage };
    }
    const m = /^screenplay\.chunk\.(\d+)$/.exec(req.purpose);
    const chunk = m ? sp.chunks[Number(m[1])] : undefined;
    if (!chunk) throw new Error(`mock LLM: no fixture answer for ${req.purpose}`);
    return { data: { shots: chunk.shots, continuity: '' } as T, usage };
  }
}
