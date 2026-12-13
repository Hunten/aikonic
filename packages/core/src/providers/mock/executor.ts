import { stepEstimate } from '../../cost/estimate';
import { runScreenplayStep } from '../screenplay-step';
import { PermanentStepError } from '../types';
import type { StepExecutor } from '../registry';
import { MockLLMProvider } from './llm';

/**
 * Phase 1 mock step executor: waits `stepMs` and reports success at zero actual cost. Estimates come from the real
 * price table, so the run-time budget gate is exercised in mock runs too.
 * - SCREENPLAY runs the screenplay engine on the mock LLM (fixture answers by purpose: `one-minute.json` /
 *   `ten-minute.json`), which writes `screenplay.json` deep-equal to the fixture; the runner validates that file.
 * - A fixture shot with `"mockFail": true` fails its VIDEO step once (the first time it runs), so Retry can be tested.
 */
export function createMockExecutor(stepMs: number): StepExecutor {
  return {
    provider: 'mock',
    estimate: ({ episode, shot, step }) => stepEstimate(step.step, shot?.spec ?? null, episode.qualityProfile),
    run: (ctx) =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            if (ctx.step.step === 'SCREENPLAY') {
              const llm = new MockLLMProvider(ctx.episode.targetSec);
              runScreenplayStep(ctx, llm, { bible: 'mock', chunks: 'mock' }).then(resolve, reject);
              return;
            }
            // Fails only the first run: not after an automatic retry, not after a manual retry (new cycle).
            const firstRun = ctx.priorFailures === 0 && Number(ctx.step.outputMeta?.cycle ?? 0) === 0;
            if (ctx.step.step === 'VIDEO' && ctx.shot?.spec.mockFail && firstRun) {
              reject(new PermanentStepError('Simulated failure (mock): press Retry for this shot.'));
              return;
            }
            resolve({ credits: 0, usdMicros: 0, outputMeta: { mock: true } });
          } catch (e) {
            reject(e);
          }
        }, stepMs);
      }),
  };
}
