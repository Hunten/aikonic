-- 007: Magnific credits actually charged (DECISIONS 2026-12-12 late evening: per-day cap). One row per charge reported
-- by a provider, success or failure. No foreign key and no cascade: deleting an episode must not give back the day's
-- spend. `created_at` is epoch milliseconds (day windows are ranges on it).
CREATE TABLE credit_spend (
  id INTEGER PRIMARY KEY,
  episode_id TEXT,
  step_id TEXT,
  step TEXT NOT NULL,
  credits INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX credit_spend_time ON credit_spend(created_at);
CREATE INDEX credit_spend_episode ON credit_spend(episode_id, created_at);
-- Admin counters of MCP launches per day read llm_calls by time.
CREATE INDEX llm_calls_time ON llm_calls(created_at);
