import type { CommandRunner } from '../health/checks';

/**
 * The ffmpeg filters, encoders and muxers the code really uses (PLAN-PHASE3 A2). Health check and `pnpm preflight`
 * fail with the missing names. This ffmpeg build has no drawtext/subtitles/ass: shots are identified by colour.
 */
export const REQUIRED_FILTERS = [
  'scale', 'pad', 'setsar', 'fps', 'format', 'tpad', 'adelay', 'apad', 'asplit', 'volume', 'sidechaincompress',
  'amix', 'aformat', 'color', 'drawbox', 'gradients', 'aevalsrc', 'anullsrc', 'sine',
] as const;
export const REQUIRED_ENCODERS = ['libx264', 'aac', 'png', 'pcm_s16le'] as const;
export const REQUIRED_MUXERS = ['mpegts', 'mp4', 'wav', 'image2'] as const;

/** Names in the second column of `ffmpeg -filters` / `-encoders` / `-muxers` output (after the `--` separator). */
export function parseListing(out: string): Set<string> {
  const names = new Set<string>();
  const lines = out.split('\n');
  const start = lines.findIndex((l) => /^\s*-{2,}\s*$/.test(l));
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*\S+\s+(\S+)/.exec(l);
    if (m) for (const n of m[1]!.split(',')) names.add(n);
  }
  return names;
}

export type Missing = { filters: string[]; encoders: string[]; muxers: string[] };

export function missingCapabilities(listings: { filters: string; encoders: string; muxers: string }): Missing {
  const f = parseListing(listings.filters);
  const e = parseListing(listings.encoders);
  const m = parseListing(listings.muxers);
  return {
    filters: REQUIRED_FILTERS.filter((x) => !f.has(x)),
    encoders: REQUIRED_ENCODERS.filter((x) => !e.has(x)),
    muxers: REQUIRED_MUXERS.filter((x) => !m.has(x)),
  };
}

export async function checkCapabilities(
  run: CommandRunner,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const q = (flag: string) => run('ffmpeg', ['-hide_banner', flag], { env, timeoutMs: 5000 });
  const [filters, encoders, muxers] = await Promise.all([q('-filters'), q('-encoders'), q('-muxers')]);
  for (const r of [filters, encoders, muxers]) {
    if (r.code !== 0) return { ok: false, detail: `ffmpeg listing failed: ${r.error ?? r.stderr.slice(-200)}` };
  }
  const miss = missingCapabilities({ filters: filters.stdout, encoders: encoders.stdout, muxers: muxers.stdout });
  const all = [...miss.filters, ...miss.encoders, ...miss.muxers];
  if (all.length === 0) return { ok: true };
  return { ok: false, detail: `ffmpeg is missing: ${all.join(', ')}` };
}
