import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@serial/core/db/client';
import { migrate } from '@serial/core/db/migrate';
import { EnvError, loadDotEnvFile, loadEnv } from '@serial/core/env';
import { createMediaKit } from '@serial/core/media/ffmpeg';
import { buildExecutor } from '@serial/core/providers/registry';
import { acquireLock, LockHeldError } from '@serial/core/runner/lock';
import { Runner } from '@serial/core/runner/runner';
import { buildApp } from './app';

/** Boot: env, migrations, lock, runner, http (PLAN section 2). */
const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

async function main(): Promise<void> {
  loadDotEnvFile(join(ROOT, '.env'));
  let env;
  try {
    env = loadEnv();
  } catch (e) {
    if (e instanceof EnvError) {
      console.error(`${e.message}\n\nCopy .env.example to .env and fill in APP_PASSWORD, ADMIN_PASSWORD and SESSION_SECRET.`);
      process.exit(1);
    }
    throw e;
  }
  const dataDir = resolve(ROOT, env.DATA_DIR);
  // The server renders real media files with ffmpeg (mock providers in mock/hybrid); tests use the file-less default.
  const executor = buildExecutor(env, { kit: createMediaKit({ concurrency: env.CONCURRENCY_FFMPEG }) });
  // Take the single-instance lock before touching the database, so a refused second instance never migrates.
  let lock;
  try {
    lock = acquireLock(dataDir);
  } catch (e) {
    if (e instanceof LockHeldError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }
  const db = openDb(join(dataDir, 'app.db'));
  migrate(db);

  const runner = new Runner({ db, env, dataDir, executor, lock, log: (m) => console.log(`[runner] ${m}`) });
  runner.start();

  const production = process.env.NODE_ENV === 'production';
  const webDist = join(ROOT, 'apps/web/dist');
  if (production && !existsSync(join(webDist, 'index.html'))) {
    console.warn('apps/web/dist is missing: run `pnpm build` to serve the web UI.');
  }
  const { app } = await buildApp({
    env,
    db,
    runner,
    dataDir,
    webDist: production ? webDist : null,
    logger: { level: production ? 'info' : 'debug' },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`${signal}: shutting down`);
    runner.stop();
    try {
      await app.close();
    } finally {
      db.close();
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: env.PORT, host: '127.0.0.1' });
  app.log.info(`AIKONIC (serial-studio) on http://localhost:${env.PORT} (PROVIDER_MODE=${env.PROVIDER_MODE}, data: ${dataDir})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
