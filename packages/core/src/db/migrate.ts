import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowIso, type Db } from './client';

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

export type Migration = { version: number; name: string; sql: string };

export function listMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: Number(f.slice(0, 3)), name: f, sql: readFileSync(join(dir, f), 'utf8') }));
}

/** Apply pending migrations in order, each inside its own transaction. Returns the versions applied. */
export function migrate(db: Db, dir = MIGRATIONS_DIR): number[] {
  const applied: number[] = [];
  const hasTable = db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
  );
  const done = new Set<number>(
    hasTable && hasTable.n > 0
      ? db.all<{ version: number }>('SELECT version FROM schema_migrations').map((r) => r.version)
      : [],
  );
  for (const m of listMigrations(dir)) {
    if (done.has(m.version)) continue;
    db.tx(() => {
      db.exec(m.sql);
      db.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', m.version, nowIso());
    });
    applied.push(m.version);
  }
  return applied;
}
