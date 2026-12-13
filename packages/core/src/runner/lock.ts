import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export type LockInfo = { pid: number; startedAt: string };

export class LockHeldError extends Error {
  constructor(
    public readonly holder: LockInfo,
    public readonly path: string,
  ) {
    super(
      `Another Serial Studio runner is already using this DATA_DIR (pid ${holder.pid}, started ${holder.startedAt}). ` +
        `Stop it first, or remove ${path} if you are sure it is not running.`,
    );
    this.name = 'LockHeldError';
  }
}

export function lockPath(dataDir: string): string {
  return join(dataDir, 'runner.lock');
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readLock(dataDir: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath(dataDir), 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.pid !== 'number') return null;
    return { pid: parsed.pid, startedAt: String(parsed.startedAt ?? '') };
  } catch {
    return null;
  }
}

export type Lock = { info: LockInfo; path: string; release(): void };

/**
 * Single-instance lock (PLAN section 5): `data/runner.lock` created with flag 'wx'. A lock whose pid is alive
 * (including this very process) refuses; a lock with a dead pid is replaced.
 */
export function acquireLock(dataDir: string, pid = process.pid): Lock {
  mkdirSync(dataDir, { recursive: true });
  const path = lockPath(dataDir);
  const info: LockInfo = { pid, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, JSON.stringify(info));
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        info,
        path,
        release() {
          if (released) return;
          released = true;
          const cur = readLock(dataDir);
          if (cur && cur.pid === info.pid && cur.startedAt === info.startedAt) {
            try {
              unlinkSync(path);
            } catch {
              // already gone
            }
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const holder = readLock(dataDir);
      if (holder && isPidAlive(holder.pid)) throw new LockHeldError(holder, path);
      // Stale (dead pid or unreadable): replace it.
      try {
        unlinkSync(path);
      } catch {
        // raced with someone else; retry
      }
    }
  }
  const holder = readLock(dataDir) ?? { pid: -1, startedAt: 'unknown' };
  throw new LockHeldError(holder, path);
}
