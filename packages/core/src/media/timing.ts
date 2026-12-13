/**
 * TIMING rules (PLAN section 8, DECISIONS 2026-12-12 late evening). Pure functions.
 * need = speech + 300 ms lead-in + 400 ms tail; the clip is the smallest of 4 / 6 / 8 s (Veo 3.1 Lite) that holds it;
 * longer speech is split. Amendment 3: a single clause that cannot be split fails the shot with `line_too_long`.
 */
export const LEAD_IN_MS = 300;
export const TAIL_MS = 400;
/** Clip lengths the video model makes, shortest first. */
export const CLIP_SECONDS = [4, 6, 8] as const;
export type ClipSeconds = (typeof CLIP_SECONDS)[number];
/** Longest speech that still fits an 8 s shot (8 000 - 300 - 400). */
export const MAX_SPEECH_MS = 8_000 - LEAD_IN_MS - TAIL_MS;
/** A child shot from a split may split once more; deeper than this fails with `line_too_long`. */
export const MAX_SPLIT_DEPTH = 2;

export function planTiming(voiceMs: number): ClipSeconds | 'split' {
  const need = voiceMs + LEAD_IN_MS + TAIL_MS;
  return CLIP_SECONDS.find((s) => need <= s * 1000) ?? 'split';
}

/** A clip length the video model accepts for a planned length (legacy 5 -> 6, 10 -> 8; anything else the nearest). */
export function clipSecondsFor(sec: number): ClipSeconds {
  if (sec <= 4) return 4;
  if (sec <= 6) return 6;
  return 8;
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** Token ends a sentence (., !, ?, … possibly followed by closing quotes/brackets). */
const SENTENCE_END = /[.!?…]["'»”)\]]*$/;
/** Token ends a clause (comma, semicolon, colon) or is a dash between clauses. */
const CLAUSE_END = /[,;:]["'»”)\]]*$/;
const DASH = /^[—–-]$/;

function splitAt(ws: string[], boundaries: number[]): [string, string] | null {
  if (boundaries.length === 0) return null;
  const mid = ws.length / 2;
  const best = boundaries.reduce((a, b) => (Math.abs(b - mid) < Math.abs(a - mid) ? b : a));
  return [ws.slice(0, best).join(' '), ws.slice(best).join(' ')];
}

/**
 * Splits a line into two parts at the sentence boundary nearest the middle, else at a clause boundary; never inside
 * a clause. Returns null when the line is a single clause. The parts joined by a space have the input's words.
 */
export function splitLine(text: string): [string, string] | null {
  const ws = words(text);
  const sentence: number[] = [];
  const clause: number[] = [];
  for (let i = 0; i < ws.length - 1; i++) {
    const w = ws[i]!;
    if (SENTENCE_END.test(w)) sentence.push(i + 1);
    else if (CLAUSE_END.test(w)) clause.push(i + 1);
    else if (DASH.test(ws[i + 1]!) && i + 2 < ws.length) clause.push(i + 1);
  }
  return splitAt(ws, sentence) ?? splitAt(ws, clause);
}
