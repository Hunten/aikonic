import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CharacterSchema, StyleBibleSchema, type Character, type StyleBible } from '../../screenplay/schema';
import { QualityProfileSchema, type QualityProfile } from '../../quality';
import {
  EPISODE_STATUSES,
  episodeTransition,
  type EpisodeEvent,
  type EpisodeStatus,
} from '../../state/episode';
import { nowIso, type Db, type Params } from '../client';
import { insertEvent } from './events';

export type EpisodeRow = {
  id: string;
  title: string | null;
  prompt: string;
  genre: string;
  visual_style: string;
  language: string;
  aspect: '16:9' | '9:16';
  target_sec: number;
  status: string;
  resume_status: string | null;
  pause_reason: string | null;
  pause_code: string | null;
  queue_pos: number | null;
  style_bible: string | null;
  characters: string | null;
  quality_profile: string;
  est_credits: number | null;
  est_usd_micros: number | null;
  cost_confirmed_at: string | null;
  spent_credits: number;
  spent_usd_micros: number;
  playable_at: string | null;
  completed_at: string | null;
  error: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
};

export type Episode = {
  id: string;
  title: string | null;
  prompt: string;
  genre: string;
  visualStyle: string;
  language: string;
  aspect: '16:9' | '9:16';
  targetSec: number;
  status: EpisodeStatus;
  resumeStatus: EpisodeStatus | null;
  pauseReason: string | null;
  /** Why it paused, as a code the UI translates (pauseReason is the English detail). */
  pauseCode: string | null;
  queuePos: number | null;
  styleBible: StyleBible | null;
  characters: Character[] | null;
  qualityProfile: QualityProfile;
  estCredits: number | null;
  estUsdMicros: number | null;
  costConfirmedAt: string | null;
  spentCredits: number;
  spentUsdMicros: number;
  playableAt: string | null;
  playable: boolean;
  completedAt: string | null;
  error: string | null;
  /** Why it failed, as a code the UI translates (error is the English detail). */
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
};

const StatusSchema = z.enum(EPISODE_STATUSES);

function parseJson<T>(schema: z.ZodType<T>, text: string | null): T | null {
  if (text === null) return null;
  return schema.parse(JSON.parse(text));
}

export function mapEpisode(r: EpisodeRow): Episode {
  return {
    id: r.id,
    title: r.title,
    prompt: r.prompt,
    genre: r.genre,
    visualStyle: r.visual_style,
    language: r.language,
    aspect: r.aspect,
    targetSec: r.target_sec,
    status: StatusSchema.parse(r.status),
    resumeStatus: r.resume_status === null ? null : StatusSchema.parse(r.resume_status),
    pauseReason: r.pause_reason,
    pauseCode: r.pause_code ?? null,
    queuePos: r.queue_pos,
    styleBible: parseJson(StyleBibleSchema, r.style_bible),
    characters: parseJson(z.array(CharacterSchema), r.characters),
    qualityProfile: QualityProfileSchema.parse(JSON.parse(r.quality_profile)),
    estCredits: r.est_credits,
    estUsdMicros: r.est_usd_micros,
    costConfirmedAt: r.cost_confirmed_at,
    spentCredits: r.spent_credits,
    spentUsdMicros: r.spent_usd_micros,
    playableAt: r.playable_at,
    playable: r.playable_at !== null,
    completedAt: r.completed_at,
    error: r.error,
    errorCode: r.error_code ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type NewEpisode = {
  prompt: string;
  genre: string;
  visualStyle: string;
  language: string;
  aspect: '16:9' | '9:16';
  targetSec: number;
  qualityProfile: QualityProfile;
  title?: string | null;
};

/** Creates the episode as DRAFT and enqueues it (DRAFT -> QUEUED) in one transaction. */
export function createEpisode(db: Db, input: NewEpisode): Episode {
  const id = randomUUID();
  return db.tx(() => {
    const now = nowIso();
    db.run(
      `INSERT INTO episodes (id, title, prompt, genre, visual_style, language, aspect, target_sec, status,
         quality_profile, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`,
      id,
      input.title ?? null,
      input.prompt,
      input.genre,
      input.visualStyle,
      input.language,
      input.aspect,
      input.targetSec,
      JSON.stringify(QualityProfileSchema.parse(input.qualityProfile)),
      now,
      now,
    );
    return applyEpisodeEvent(db, id, 'ENQUEUE');
  });
}

export function getEpisode(db: Db, id: string): Episode | undefined {
  const r = db.get<EpisodeRow>('SELECT * FROM episodes WHERE id = ?', id);
  return r ? mapEpisode(r) : undefined;
}

export type EpisodeListItem = Episode & { shotsTotal: number; shotsReady: number; shotsFailed: number };

/** Library + queue in one query (shot counts aggregated in the same statement). */
export function listEpisodes(db: Db): EpisodeListItem[] {
  const rows = db.all<EpisodeRow & { shots_total: number; shots_ready: number; shots_failed: number }>(
    `SELECT e.*,
            COUNT(s.id) AS shots_total,
            COALESCE(SUM(s.status = 'READY'), 0) AS shots_ready,
            COALESCE(SUM(s.status = 'FAILED'), 0) AS shots_failed
       FROM episodes e LEFT JOIN shots s ON s.episode_id = e.id
      GROUP BY e.id
      ORDER BY e.created_at DESC`,
  );
  return rows.map((r) => ({
    ...mapEpisode(r),
    shotsTotal: r.shots_total,
    shotsReady: r.shots_ready,
    shotsFailed: r.shots_failed,
  }));
}

/** The queue query: next QUEUED episode by position (uses index episodes_status). */
export const NEXT_QUEUED_SQL = "SELECT * FROM episodes WHERE status = 'QUEUED' ORDER BY queue_pos LIMIT 1";

export function nextQueued(db: Db): Episode | undefined {
  const r = db.get<EpisodeRow>(NEXT_QUEUED_SQL);
  return r ? mapEpisode(r) : undefined;
}

export function countQueued(db: Db): number {
  // A queued episode that was paused still holds its place (otherwise pausing evades MAX_QUEUE_SIZE).
  return (
    db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM episodes WHERE status = 'QUEUED' OR (status LIKE 'PAUSED_%' AND resume_status = 'QUEUED')",
    )?.n ?? 0
  );
}

/**
 * Statuses that occupy the single generation slot: an episode being scripted, waiting for cost
 * confirmation, generating, or paused from one of those.
 */
export const SLOT_STATUSES = ['SCRIPTING', 'AWAITING_COST_CONFIRM', 'GENERATING'] as const;

export function slotHolder(db: Db): Episode | undefined {
  const r = db.get<EpisodeRow>(
    `SELECT * FROM episodes
      WHERE status IN ('SCRIPTING','AWAITING_COST_CONFIRM','GENERATING')
         OR (status LIKE 'PAUSED_%' AND resume_status IN ('SCRIPTING','AWAITING_COST_CONFIRM','GENERATING'))
      ORDER BY created_at LIMIT 1`,
  );
  return r ? mapEpisode(r) : undefined;
}

const PATCHABLE = {
  title: 'title',
  styleBible: 'style_bible',
  characters: 'characters',
  estCredits: 'est_credits',
  estUsdMicros: 'est_usd_micros',
  costConfirmedAt: 'cost_confirmed_at',
  spentCredits: 'spent_credits',
  spentUsdMicros: 'spent_usd_micros',
  playableAt: 'playable_at',
  completedAt: 'completed_at',
  error: 'error',
  errorCode: 'error_code',
  pauseReason: 'pause_reason',
  pauseCode: 'pause_code',
} as const;

export type EpisodePatch = {
  title?: string | null;
  styleBible?: StyleBible | null;
  characters?: Character[] | null;
  estCredits?: number | null;
  estUsdMicros?: number | null;
  costConfirmedAt?: string | null;
  spentCredits?: number;
  spentUsdMicros?: number;
  playableAt?: string | null;
  completedAt?: string | null;
  error?: string | null;
  errorCode?: string | null;
  pauseReason?: string | null;
  pauseCode?: string | null;
};

function patchSql(patch: EpisodePatch): { sets: string[]; params: Params } {
  const sets: string[] = [];
  const params: Params = [];
  for (const [k, col] of Object.entries(PATCHABLE)) {
    const v = (patch as Record<string, unknown>)[k];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    if (v === null) params.push(null);
    else if (k === 'styleBible' || k === 'characters') params.push(JSON.stringify(v));
    else params.push(v as string | number);
  }
  return { sets, params };
}

/** Update non-status fields. Status only changes through applyEpisodeEvent. */
export function updateEpisode(db: Db, id: string, patch: EpisodePatch): Episode {
  const { sets, params } = patchSql(patch);
  sets.push('updated_at = ?');
  params.push(nowIso());
  db.run(`UPDATE episodes SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  const e = getEpisode(db, id);
  if (!e) throw new Error(`episode ${id} not found`);
  return e;
}

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`);
    this.name = 'NotFoundError';
  }
}

/** Load, transition, save and append an `episode.status` event atomically. */
export function applyEpisodeEvent(db: Db, id: string, event: EpisodeEvent, patch: EpisodePatch = {}): Episode {
  return db.tx(() => {
    const cur = getEpisode(db, id);
    if (!cur) throw new NotFoundError('episode', id);
    const next = episodeTransition({ status: cur.status, resumeStatus: cur.resumeStatus }, event);
    let queuePos: number | null = cur.queuePos;
    if (next.status === 'QUEUED' && cur.status !== 'QUEUED' && !cur.status.startsWith('PAUSED_')) {
      queuePos = (db.get<{ p: number | null }>('SELECT MAX(queue_pos) AS p FROM episodes')?.p ?? 0) + 1;
    }
    if (next.status !== 'QUEUED' && !next.status.startsWith('PAUSED_')) queuePos = null;
    const effectivePatch: EpisodePatch = { ...patch };
    if (!next.status.startsWith('PAUSED_')) {
      effectivePatch.pauseReason = null;
      effectivePatch.pauseCode = null;
    }
    if (event === 'RETRY') {
      effectivePatch.error = null;
      effectivePatch.errorCode = null;
    }
    const { sets, params } = patchSql(effectivePatch);
    sets.push('status = ?', 'resume_status = ?', 'queue_pos = ?', 'updated_at = ?');
    params.push(next.status, next.resumeStatus, queuePos, nowIso());
    db.run(`UPDATE episodes SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    insertEvent(db, {
      episodeId: id,
      type: 'episode.status',
      payload: {
        id,
        from: cur.status,
        to: next.status,
        event,
        resumeStatus: next.resumeStatus,
        ...(effectivePatch.pauseReason ? { pauseReason: effectivePatch.pauseReason } : {}),
        ...(effectivePatch.pauseCode ? { pauseCode: effectivePatch.pauseCode } : {}),
        ...(patch.error ? { error: patch.error } : {}),
        ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
      },
    });
    return getEpisode(db, id)!;
  });
}

export function deleteEpisodeRows(db: Db, id: string): boolean {
  return db.tx(() => db.run('DELETE FROM episodes WHERE id = ?', id).changes > 0);
}
