-- 004: Phase 2 screenplay engine. One llm_calls row per claude invocation: the invocation number within its call
-- (1 = first, 2-3 = repairs) and an index for the per-episode lookups (viewer "Claude calls used", admin usage).
ALTER TABLE llm_calls ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
CREATE INDEX llm_calls_episode ON llm_calls(episode_id, id);
