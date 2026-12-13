-- 001_init: schema exactly as docs/PLAN.md section 3.
-- journal_mode / foreign_keys / busy_timeout pragmas are set per connection in db/client.ts.

CREATE TABLE episodes (
  id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, genre TEXT NOT NULL, visual_style TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'ro', aspect TEXT NOT NULL CHECK (aspect IN ('16:9','9:16')),
  target_sec INTEGER NOT NULL,                 -- 60 or 600
  status TEXT NOT NULL, resume_status TEXT,    -- resume_status = where a PAUSED_* episode returns to
  pause_reason TEXT, queue_pos INTEGER,
  style_bible TEXT, characters TEXT,           -- JSON
  quality_profile TEXT NOT NULL,               -- JSON snapshot of video/image/voice/lipsync settings at creation
  est_credits INTEGER, est_usd_micros INTEGER, cost_confirmed_at TEXT,
  spent_credits INTEGER NOT NULL DEFAULT 0, spent_usd_micros INTEGER NOT NULL DEFAULT 0,
  playable_at TEXT, completed_at TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX episodes_status ON episodes(status, queue_pos);

CREATE TABLE chunks (
  id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL, act TEXT, status TEXT NOT NULL, duration_ms INTEGER,
  UNIQUE (episode_id, idx));

CREATE TABLE shots (
  id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,                        -- order inside the chunk, gapped: 1000, 2000, ...
  kind TEXT NOT NULL CHECK (kind IN ('dialogue','narration','silent')),
  status TEXT NOT NULL, spec TEXT NOT NULL,    -- JSON: the screenplay shot
  planned_sec INTEGER NOT NULL, final_sec INTEGER,   -- final_sec is 5 or 10, fixed after TTS
  parent_shot_id TEXT, attempt INTEGER NOT NULL DEFAULT 0,
  qa_score REAL, warning TEXT, error TEXT, updated_at TEXT NOT NULL,
  UNIQUE (chunk_id, idx));
CREATE INDEX shots_episode ON shots(episode_id, status);

CREATE TABLE steps (                           -- one row per (shot, step, attempt): the idempotency ledger
  id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  shot_id TEXT REFERENCES shots(id) ON DELETE CASCADE,   -- NULL for episode-level steps (screenplay, refs)
  step TEXT NOT NULL,                          -- SCREENPLAY REF_IMAGE VOICE START_FRAME END_FRAME VIDEO LIPSYNC QA MIX
  subject TEXT NOT NULL DEFAULT '',            -- e.g. character id for REF_IMAGE
  attempt INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
  provider TEXT, remote_ref TEXT,              -- provider job id / creation URL, saved BEFORE waiting
  input_hash TEXT NOT NULL, output_path TEXT, output_meta TEXT,   -- JSON: duration_ms, width, ...
  est_credits INTEGER NOT NULL DEFAULT 0, credits INTEGER NOT NULL DEFAULT 0, usd_micros INTEGER NOT NULL DEFAULT 0,
  error TEXT, started_at TEXT, finished_at TEXT);
-- shot_id can be NULL and SQLite treats NULLs as distinct, so uniqueness is an expression index:
CREATE UNIQUE INDEX steps_key ON steps(episode_id, COALESCE(shot_id,''), step, subject, attempt);
CREATE INDEX steps_open ON steps(status, episode_id);
CREATE INDEX steps_shot ON steps(shot_id, step);

CREATE TABLE events (                          -- append-only; feeds SSE replay and the admin log
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT, shot_id TEXT,
  type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX events_episode ON events(episode_id, id);

CREATE TABLE llm_calls (                       -- every claude -p call: tokens, duration, outcome
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT, purpose TEXT NOT NULL, model TEXT,
  input_tokens INTEGER, cache_write_tokens INTEGER, cache_read_tokens INTEGER, output_tokens INTEGER,
  duration_ms INTEGER, ok INTEGER NOT NULL, error TEXT, created_at TEXT NOT NULL);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- runner_paused, last_rate_limit_at, ...
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
