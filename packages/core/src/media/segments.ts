import type { Db } from '../db/client';
import { listShotsOrdered, type Shot } from '../db/repos/shots';
import { listDoneSteps, type Step } from '../db/repos/steps';
import { spokenText } from '../providers/mock/media';
import { FALLBACK_SUBJECT } from '../providers/registry';
import { stripTags } from '../screenplay/rules';
import { isDroppedShot } from '../state/shot';
import { LEAD_IN_MS } from './timing';

/**
 * The READY prefix of an episode in film order: one HLS segment per shot (a dropped shot has none), with the same
 * duration the playlist uses (the MIX output's own length, else the shot's planned/final length). Shared by the runner
 * (playlist) and the captions, so a caption is always timed to the segment the viewer sees.
 */
export type ReadySegment = { shot: Shot & { seq: number }; source: string; durationMs: number; mix: Step | undefined };

export function readySegments(db: Db, episodeId: string): ReadySegment[] {
  const shots = listShotsOrdered(db, episodeId);
  const mix = latestByShot(listDoneSteps(db, episodeId, 'MIX'));
  const out: ReadySegment[] = [];
  for (const sh of shots) {
    if (sh.status !== 'READY') break;
    if (isDroppedShot(sh)) continue;
    const m = mix.get(sh.id);
    const durationMs = Number(m?.outputMeta?.durationMs ?? (sh.finalSec ?? sh.plannedSec) * 1000);
    out.push({ shot: sh, source: m?.outputPath ?? '', durationMs, mix: m });
  }
  return out;
}

function latestByShot(steps: Step[]): Map<string, Step> {
  const m = new Map<string, Step>();
  for (const s of steps) {
    const prev = s.shotId ? m.get(s.shotId) : undefined;
    if (s.shotId && (!prev || s.attempt > prev.attempt)) m.set(s.shotId, s);
  }
  return m;
}

/**
 * A caption cue for the player (owner requirement 2026-12-12). This is ALL a site session receives of the screenplay:
 * the spoken words (dialogue and narration, voice tags removed) and their times. No speaker, no prompt, no shot data.
 */
export type CaptionCue = { startMs: number; endMs: number; text: string };

/** Longest text of one cue (two lines of ~42 characters); a longer line is split at sentence, comma or word ends. */
export const CUE_MAX_CHARS = 84;
const MIN_CUE_MS = 700;

/**
 * Captions of the first `segments` READY segments (what the playlist already offers): each voiced shot's line, starting
 * when its voice starts in the mix (dialogue with lip-sync at 0, narration and still-frame substitutes after the
 * lead-in) and lasting the measured voice (else to the end of the segment), never past its segment.
 */
export function captionCues(db: Db, episodeId: string, segments: number): CaptionCue[] {
  if (segments <= 0) return [];
  const voice = latestByShot(listDoneSteps(db, episodeId, 'VOICE'));
  const cues: CaptionCue[] = [];
  let at = 0;
  for (const seg of readySegments(db, episodeId).slice(0, segments)) {
    const start = at;
    const end = at + seg.durationMs;
    at = end;
    const raw = spokenText(seg.shot.spec);
    const text = raw ? stripTags(raw).replace(/\s+/g, ' ').trim() : '';
    if (!text) continue;
    const fallback = seg.mix?.subject === FALLBACK_SUBJECT;
    const lipSynced = seg.shot.spec.kind === 'dialogue' && !fallback && (seg.mix?.provider ?? '').includes('magnific-mcp');
    const from = Math.min(end - MIN_CUE_MS, start + (lipSynced ? 0 : LEAD_IN_MS));
    const voiceMs = Number(voice.get(seg.shot.id)?.outputMeta?.durationMs);
    const to = Number.isFinite(voiceMs) && voiceMs > 0 ? Math.min(end, from + voiceMs + 250) : end;
    cues.push(...splitCue(text, Math.max(start, from), Math.max(to, Math.max(start, from) + MIN_CUE_MS)));
  }
  return cues.map((c) => ({ startMs: Math.round(c.startMs), endMs: Math.round(c.endMs), text: c.text }));
}

/** Splits a long line into readable cues, each timed in proportion to its length. */
export function splitCue(text: string, startMs: number, endMs: number): CaptionCue[] {
  const parts = chunkText(text, CUE_MAX_CHARS);
  const total = parts.reduce((t, p) => t + p.length, 0) || 1;
  let t = startMs;
  return parts.map((p, i) => {
    const d = ((endMs - startMs) * p.length) / total;
    const cue = { startMs: t, endMs: i === parts.length - 1 ? endMs : t + d, text: p };
    t += d;
    return cue;
  });
}

function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  // Prefer a sentence end, then a comma/semicolon/dash, then a space, as close to the middle as possible.
  const mid = text.length / 2;
  let best = -1;
  for (const re of [/[.!?…]["”»]?\s/g, /[,;:–—]\s/g, /\s/g]) {
    for (const m of text.matchAll(re)) {
      const cut = m.index! + m[0].length;
      if (cut <= 0 || cut >= text.length) continue;
      if (best < 0 || Math.abs(cut - mid) < Math.abs(best - mid)) best = cut;
    }
    if (best > 0 && text.slice(0, best).trim().length <= max * 1.25) break;
  }
  if (best <= 0) best = max;
  return [...chunkText(text.slice(0, best).trim(), max), ...chunkText(text.slice(best).trim(), max)].filter(Boolean);
}
