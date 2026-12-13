-- 002: USD estimate per step, so the run-time budget gate can check MAX_USD_PER_EPISODE (review finding 2).
ALTER TABLE steps ADD COLUMN est_usd_micros INTEGER NOT NULL DEFAULT 0;
