import type { Db } from '../db/client';
import { recordSpend, spentToday } from '../db/repos/creditSpend';
import { getEpisode, updateEpisode } from '../db/repos/episodes';
import { insertEvent } from '../db/repos/events';
import { addStepCredits, checkpointStep, getStep, listStepsByEpisode, type Step } from '../db/repos/steps';

/**
 * Books credits on a step at once: the step's credits, the episode's spend and the day ledger (`credit_spend`, kept
 * when the episode is deleted). Negative = an estimate booked earlier corrected down to the price the tool itself
 * reported. The step row may be gone (a SPLIT replaced its shot): the money still reaches ledger and episode.
 */
export function bookCredits(db: Db, step: Pick<Step, 'id' | 'episodeId' | 'step'>, credits: number): void {
  if (!Number.isFinite(credits) || Math.round(credits) === 0) return;
  db.tx(() => {
    if (getStep(db, step.id)) addStepCredits(db, step.id, credits);
    recordSpend(db, { episodeId: step.episodeId, stepId: step.id, step: step.step, credits });
    const ep = getEpisode(db, step.episodeId);
    if (!ep) return;
    const e2 = updateEpisode(db, ep.id, { spentCredits: Math.max(0, ep.spentCredits + Math.round(credits)) });
    insertEvent(db, {
      episodeId: ep.id,
      type: 'cost.updated',
      payload: { id: ep.id, spentCredits: e2.spentCredits, spentUsdMicros: e2.spentUsdMicros, spentToday: spentToday(db) },
    });
  });
}

/**
 * REVIEW-PIPELINE item 6: before a film stops (cancel, fail) or its rows are deleted, every Magnific creation that may
 * exist and is not booked yet is booked at its estimate: a step with a creation id, or with a submit marker of its
 * current cycle whose tool call was not shown to be absent. Booked amounts are read from the DB (`mcpRefCharged`), so a
 * late answer of the aborted launch never books the same creation twice. Returns the credits booked.
 */
export function bookOutstanding(db: Db, episodeId: string): number {
  return db.tx(() => {
    let total = 0;
    for (const s of listStepsByEpisode(db, episodeId)) {
      if (s.estCredits <= 0) continue;
      const m = s.outputMeta ?? {};
      const pending = m.mcpSubmitPending !== undefined && m.mcpSubmitPending !== null && m.mcpSubmitPending === Number(m.cycle ?? 0);
      const maybeCreated = !!s.remoteRef || (pending && m.mcpToolCalled !== false);
      if (!maybeCreated || Number(m.mcpRefCharged ?? 0) > 0) continue;
      bookCredits(db, s, s.estCredits);
      checkpointStep(db, s.id, { meta: { mcpRefCharged: s.estCredits, mcpCreditsAssumed: true } });
      total += s.estCredits;
    }
    return total;
  });
}
