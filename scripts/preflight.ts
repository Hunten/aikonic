import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvFile, loadEnvLenient } from '../packages/core/src/env';
import { runHealthChecks, type HealthCheck } from '../packages/core/src/health/checks';

/** Prints the pre-flight table (same checks as /admin) and exits 1 on any `fail`. Never runs claude -p. */
const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
loadDotEnvFile(join(ROOT, '.env'));
const { env, issues, missing } = loadEnvLenient(process.env);
const dataDir = resolve(ROOT, env.DATA_DIR);

const checks: HealthCheck[] = await runHealthChecks({ env, dataDir, envIssues: issues, envMissing: missing });
const mark: Record<HealthCheck['status'], string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skipped: 'SKIP' };
const w = Math.max(...checks.map((c) => c.label.length));
console.log(`AIKONIC (serial-studio) pre-flight (PROVIDER_MODE=${env.PROVIDER_MODE}, DATA_DIR=${dataDir})\n`);
for (const c of checks) console.log(`${mark[c.status]}  ${c.label.padEnd(w)}  ${c.detail}`);
const failed = checks.filter((c) => c.status === 'fail');
console.log(`\n${checks.length} checks: ${failed.length} fail, ${checks.filter((c) => c.status === 'warn').length} warn.`);
process.exit(failed.length > 0 ? 1 : 0);
