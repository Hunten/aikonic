-- 005: sign out ends only the caller's session (REVIEW-WATCH-LIVE M2). One row per signed-out site session value;
-- rows are pruned once the cookie would have expired anyway. Looked up by primary key on every signed-in request.
CREATE TABLE revoked_sessions (
  sid TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX revoked_sessions_expires ON revoked_sessions(expires_at);
