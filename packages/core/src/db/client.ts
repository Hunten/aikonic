import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/**
 * All SQLite access goes through this folder (CLAUDE.md). `node:sqlite` is experimental in Node 24 and prints an
 * ExperimentalWarning on load; only that warning is filtered, and the module is loaded lazily via
 * process.getBuiltinModule so the filter is installed first.
 */
let warningFilterInstalled = false;
function installSqliteWarningFilter(): void {
  if (warningFilterInstalled) return;
  warningFilterInstalled = true;
  const original = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning.message;
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    const name = typeof warning === 'string' ? type : warning.name;
    if ((name === 'ExperimentalWarning' || type === 'ExperimentalWarning') && /sqlite/i.test(msg)) return;
    return (original as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

function sqliteModule(): typeof import('node:sqlite') {
  installSqliteWarningFilter();
  return process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
}

export type EventRow = {
  id: number;
  episode_id: string | null;
  shot_id: string | null;
  type: string;
  payload: string;
  created_at: string;
};

export type Params = SQLInputValue[];

export class Db {
  readonly raw: DatabaseSync;
  /** Emits 'event' (EventRow) after the transaction that inserted the row has committed. */
  readonly bus = new EventEmitter();
  private depth = 0;
  private pending: EventRow[] = [];

  constructor(
    readonly path: string,
  ) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync } = sqliteModule();
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.bus.setMaxListeners(0);
  }

  all<T>(sql: string, ...params: Params): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }
  get<T>(sql: string, ...params: Params): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: Params): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Run fn in a transaction (nested calls join the outer one). Events are published after commit. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    let result: T;
    try {
      result = fn();
      this.raw.exec('COMMIT');
    } catch (e) {
      this.pending = [];
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // ignore rollback errors; the original error matters
      }
      throw e;
    } finally {
      this.depth = 0;
    }
    const events = this.pending;
    this.pending = [];
    for (const ev of events) this.bus.emit('event', ev);
    return result;
  }

  /** Queue an event row for publication; called by the events repo inside a transaction. */
  publish(row: EventRow): void {
    if (this.depth > 0) this.pending.push(row);
    else this.bus.emit('event', row);
  }

  close(): void {
    this.raw.close();
  }
}

export function openDb(path: string): Db {
  return new Db(path);
}

export function nowIso(): string {
  return new Date().toISOString();
}
