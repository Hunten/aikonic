-- 006: creation limits (REVIEW-WATCH-LIVE L1). One row per successful "create episode", kept when the episode is
-- cancelled or deleted, so create + cancel + delete cycles still count. `session_id` is a hash of the site session.
CREATE TABLE episode_creations (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX episode_creations_time ON episode_creations(created_at);
CREATE INDEX episode_creations_session ON episode_creations(session_id, created_at);
