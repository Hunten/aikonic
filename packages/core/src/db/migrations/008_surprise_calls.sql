-- 008: "Surprise me" idea calls (DECISIONS 2026-12-12 night, item 10). One row per call that was allowed to start
-- (reserved BEFORE `claude -p` runs, so a failed call counts too): per-session and global day limits read it.
-- `session_id` is a hash of the site session; `created_at` is epoch milliseconds.
CREATE TABLE surprise_calls (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX surprise_calls_time ON surprise_calls(created_at);
CREATE INDEX surprise_calls_session ON surprise_calls(session_id, created_at);
