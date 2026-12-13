-- 003: machine-readable codes next to the free-text details, so the UI can translate (EN/RO) why an episode
-- failed or paused. The free-text columns keep an English detail.
ALTER TABLE episodes ADD COLUMN error_code TEXT;
ALTER TABLE episodes ADD COLUMN pause_code TEXT;
