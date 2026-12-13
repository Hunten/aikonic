import type { Db } from '../client';

/** Revoke one site session value until `expiresAtMs` (when the cookie would expire anyway); prunes expired rows. */
export function revokeSession(db: Db, sid: string, expiresAtMs: number, now = Date.now()): void {
  db.tx(() => {
    db.run('DELETE FROM revoked_sessions WHERE expires_at <= ?', now);
    db.run('INSERT OR IGNORE INTO revoked_sessions (sid, expires_at) VALUES (?, ?)', sid, expiresAtMs);
  });
}

export function isSessionRevoked(db: Db, sid: string): boolean {
  return db.get<{ n: number }>('SELECT 1 AS n FROM revoked_sessions WHERE sid = ?', sid) !== undefined;
}
