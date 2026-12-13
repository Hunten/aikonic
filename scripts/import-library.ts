import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImportError, importLibraryItem } from '../packages/core/src/media/libraryImport';

/**
 * `pnpm library:import [descriptor] [--no-poster]` (PLAN-WATCH W2). Default descriptor: the Raionul de noapte trailer;
 * `scripts/library/_intro.json` imports the AIKONIC intro (byte copy + manifest only, hidden from every list).
 * Writes only `<DATA_DIR>/library/<slug>/` (DATA_DIR from the environment, default ./data; `.env` is not read).
 * `CHROME_BIN` overrides the Chrome path used for the poster. Safe to rerun.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const noPoster = args.includes('--no-poster');
const descriptor = resolve(args.find((a) => !a.startsWith('--')) ?? resolve(ROOT, 'scripts/library/raionul-de-noapte.json'));
const dataDir = resolve(ROOT, process.env.DATA_DIR ?? './data');

importLibraryItem({ descriptorPath: descriptor, repoRoot: ROOT, dataDir, noPoster, chromeBin: process.env.CHROME_BIN, log: (m) => console.log(m) })
  .then((r) => {
    console.log(`${r.status}: ${r.dir}${r.warnings.length ? ` (${r.warnings.length} warning(s))` : ''}`);
  })
  .catch((e: unknown) => {
    console.error(e instanceof ImportError ? e.message : e);
    process.exit(1);
  });
