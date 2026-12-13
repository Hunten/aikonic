import { z } from 'zod';

/**
 * Zod-parsed configuration (PLAN section 12). `loadEnv()` never reads `.env` itself:
 * the server entry loads the file (process.loadEnvFile) before calling it.
 */

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const int = (def: number, min = 0) => z.coerce.number().int().min(min).default(def);

/** Empty strings in a .env file mean "not set". */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

export const PROVIDER_MODES = ['mock', 'hybrid', 'live'] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

const llmProvider = z.enum(['claude-cli', 'anthropic-api', 'mock']);
/**
 * `magnific-mcp` = the real pipeline (DECISIONS 2026-12-12 late evening): `claude -p` with only the Magnific MCP server
 * loaded calls one Magnific tool per operation. The other non-mock values are older plans that are not implemented.
 */
const mediaProvider = z.enum(['magnific-mcp', 'magnific-chrome', 'mock']);
const voiceProvider = z.enum(['magnific-mcp', 'gemini', 'magnific-elevenlabs', 'mock']);
const lipsyncProvider = z.enum(['magnific-mcp', 'mock', 'magnific-chrome', 'magnific-api']);
const musicProvider = z.enum(['mock']);
const sfxProvider = z.enum(['magnific-mcp', 'mock']);

export const envSchema = z
  .object({
    APP_PASSWORD: z
      .string({ error: 'APP_PASSWORD is required (min 12 characters)' })
      .min(12, 'APP_PASSWORD must be at least 12 characters'),
    ADMIN_PASSWORD: z
      .string({ error: 'ADMIN_PASSWORD is required (min 12 characters, different from APP_PASSWORD)' })
      .min(12, 'ADMIN_PASSWORD must be at least 12 characters'),
    SESSION_SECRET: z
      .string({ error: 'SESSION_SECRET is required (32+ random bytes as hex, e.g. `openssl rand -hex 32`)' })
      .regex(/^[0-9a-fA-F]{64,}$/, 'SESSION_SECRET must be at least 32 random bytes in hex (64+ hex chars)'),
    PORT: int(3000, 1),
    DATA_DIR: z.string().default('./data'),
    COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
    /** Host header values the server answers (L5), without port; any port is accepted. Comma-separated. */
    ALLOWED_HOSTS: z
      .string()
      .default('example.com,localhost,127.0.0.1')
      .transform((v) => v.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean))
      .pipe(z.array(z.string()).min(1, 'ALLOWED_HOSTS needs at least one host')),
    MAX_QUEUE_SIZE: int(3, 1),
    /** Creation limits (L1), counted in the database incl. cancelled and deleted episodes. */
    CREATE_LIMIT_PER_SESSION_HOUR: int(3, 1),
    CREATE_LIMIT_PER_HOUR: int(6, 1),
    CREATE_LIMIT_PER_DAY: int(20, 1),
    FIRST_PLAY_THRESHOLD_SEC: int(120, 1),
    /**
     * Owner correction 2026-12-12: a film waiting for the admin's cost approval (only when a paid provider is active)
     * stops with `cost_confirm_timeout` after this many minutes, so it never holds the single slot forever.
     */
    COST_CONFIRM_TIMEOUT_MIN: int(30, 1),
    /** auto = confirm the estimate automatically when no paid provider is active; always = the admin confirms every film. */
    COST_CONFIRM: z.enum(['auto', 'always']).default('auto'),
    /**
     * Owner requirement 2026-12-12 (DECISIONS "viteză" 1): visitors may not start new films unless this is true.
     * When false, POST /api/episodes is refused with `generation_disabled` before anything runs.
     */
    GENERATION_ENABLED: bool.default(true),
    // false = the site is open to anyone (owner decision 2026-12-13); only /admin asks for a password.
    SITE_PASSWORD_REQUIRED: bool.default(true),

    PROVIDER_MODE: z.enum(PROVIDER_MODES).default('mock'),
    LLM_PROVIDER: llmProvider.default('claude-cli'),
    QA_PROVIDER: llmProvider.default('claude-cli'),
    IMAGE_PROVIDER: mediaProvider.default('magnific-mcp'),
    VIDEO_PROVIDER: mediaProvider.default('magnific-mcp'),
    VOICE_PROVIDER: voiceProvider.default('magnific-mcp'),
    LIPSYNC_PROVIDER: lipsyncProvider.default('magnific-mcp'),
    MUSIC_PROVIDER: musicProvider.default('mock'),
    SFX_PROVIDER: sfxProvider.default('magnific-mcp'),

    CLAUDE_CLI_BIN: z.string().default('claude'),
    CLAUDE_RUNTIME_CONFIG_DIR: optionalString,
    CLAUDE_BROWSER_CONFIG_DIR: optionalString,
    LLM_MODEL: z.string().default('opus'),
    LLM_MODEL_CHUNKS: z.string().default('opus'),
    /** Model of the single trailer-screenplay call (DECISIONS "trailere de 60 s": fast by default). */
    SCREENPLAY_MODEL: z.string().default('sonnet'),
    QA_MODEL: z.string().default('sonnet'),
    BROWSER_MODEL: z.string().default('sonnet'),
    ANTHROPIC_API_KEY: optionalString,

    QUALITY_PROFILE: z.enum(['free-720p', 'paid-1080p']).default('free-720p'),
    IMAGE_MODEL: z.string().default('nano-banana-2'),
    IMAGE_RESOLUTION: z.enum(['1k', '2k', '4k']).default('1k'),
    VIDEO_MODEL: z.string().default('kling-25'),
    VIDEO_RESOLUTION: z.enum(['720p', '1080p']).default('720p'),
    VIDEO_END_FRAME: bool.default(false),
    LIPSYNC_MODEL: z.string().default('latentsync'),
    GEMINI_API_KEY: optionalString,
    GEMINI_TTS_MODEL: z.string().default('gemini-3.8-flash-lite-tts'),
    CHROME_DOWNLOAD_DIR: optionalString,
    BROWSER_MIN_GAP_SEC: int(20),

    MAX_CREDITS_PER_EPISODE: int(5000),
    /** Magnific credits actually spent per local calendar day, all films together (DECISIONS 2026-12-12 late evening). */
    MAX_CREDITS_PER_DAY: int(15000),
    /** Model of the `claude -p` calls that drive the Magnific MCP tools (one tool call per launch, no writing). */
    MCP_MODEL: z.string().default('sonnet'),
    /** Hard timeout of one MCP launch (submit or wait), in seconds. */
    MCP_TIMEOUT_SEC: int(600, 60),
    /**
     * Longest wait for one creation, from its first wait in this retry cycle, before the step fails with
     * `mcp_wait_limit` (Retry waits again on the same id, never resubmits). Time, not launches: a wait launch returns as
     * soon as any id in its batch finishes, so launch counts say nothing about a slow video.
     */
    MCP_MAX_WAIT_SEC: int(1800, 1),
    /**
     * Parallel jobs per kind (DECISIONS "paralelism maxim"). Magnific allows 16 videos, 24 images and 4 audio jobs at
     * once; these defaults stay well under it (voice + SFX share the audio slots; lip-sync is counted on its own).
     */
    CONCURRENCY_LIPSYNC: int(4, 1),
    MAX_USD_PER_EPISODE: z.coerce.number().min(0).default(1.0),
    CONCURRENCY_IMAGES: int(8, 1),
    CONCURRENCY_VIDEOS: int(8, 1),
    CONCURRENCY_AUDIO: int(4, 1),
    CONCURRENCY_BROWSER: int(1, 1),
    MOCK_STEP_MS: int(400),
    /** Mock TTS speed (words per second) for the ffmpeg mock voice. */
    MOCK_TTS_WPS: z.coerce.number().positive().default(2.4),
    /** Parallel ffmpeg processes (global semaphore). */
    CONCURRENCY_FFMPEG: int(2, 1),
  })
  .superRefine((env, ctx) => {
    if (env.ADMIN_PASSWORD.toLowerCase() === env.APP_PASSWORD.toLowerCase()) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_PASSWORD'],
        message: 'ADMIN_PASSWORD must be different from APP_PASSWORD (compared case-insensitively)',
      });
    }
    if (env.VIDEO_END_FRAME && env.VIDEO_RESOLUTION === '720p') {
      ctx.addIssue({
        code: 'custom',
        path: ['VIDEO_END_FRAME'],
        message: 'VIDEO_END_FRAME=true needs VIDEO_RESOLUTION=1080p (Kling 2.5 has no end frame at 720p)',
      });
    }
  });

export type RawEnv = z.infer<typeof envSchema>;

export type ResolvedProviders = {
  llm: z.infer<typeof llmProvider>;
  qa: z.infer<typeof llmProvider>;
  image: z.infer<typeof mediaProvider>;
  video: z.infer<typeof mediaProvider>;
  voice: z.infer<typeof voiceProvider>;
  lipsync: z.infer<typeof lipsyncProvider>;
  music: z.infer<typeof musicProvider>;
  sfx: z.infer<typeof sfxProvider>;
};

export type Env = RawEnv & { providers: ResolvedProviders };

export class EnvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvError';
  }
}

/**
 * Provider resolution from PROVIDER_MODE:
 *  - mock:   everything mock, regardless of *_PROVIDER variables.
 *  - hybrid: LLM/QA from their variables (claude-cli by default), all media mock.
 *  - live:   every provider from its own variable.
 */
export function resolveProviders(env: RawEnv): ResolvedProviders {
  if (env.PROVIDER_MODE === 'mock') {
    return { llm: 'mock', qa: 'mock', image: 'mock', video: 'mock', voice: 'mock', lipsync: 'mock', music: 'mock', sfx: 'mock' };
  }
  if (env.PROVIDER_MODE === 'hybrid') {
    return {
      llm: env.LLM_PROVIDER,
      qa: env.QA_PROVIDER,
      image: 'mock',
      video: 'mock',
      voice: 'mock',
      lipsync: 'mock',
      music: 'mock',
      sfx: 'mock',
    };
  }
  return {
    llm: env.LLM_PROVIDER,
    qa: env.QA_PROVIDER,
    image: env.IMAGE_PROVIDER,
    video: env.VIDEO_PROVIDER,
    voice: env.VOICE_PROVIDER,
    lipsync: env.LIPSYNC_PROVIDER,
    music: env.MUSIC_PROVIDER,
    sfx: env.SFX_PROVIDER,
  };
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const key = i.path.join('.') || '(root)';
    return i.message.includes(key) ? i.message : `${key}: ${i.message}`;
  });
}

/** Parse and validate configuration. Throws EnvError naming every bad variable. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // Treat empty strings as unset so `KEY=` lines in .env fall back to defaults.
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && v !== '') cleaned[k] = v;
  }
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) throw new EnvError(formatIssues(parsed.error));
  return { ...parsed.data, providers: resolveProviders(parsed.data) };
}

/**
 * Lenient variant for preflight/health: secrets may be missing; returns the issues instead of throwing
 * and falls back to placeholder secrets so the rest of the config is still usable.
 */
export function loadEnvLenient(source: Record<string, string | undefined> = process.env): {
  env: Env;
  issues: string[];
  /** Required secrets that are not set at all. */
  missing: string[];
} {
  const missing = (['APP_PASSWORD', 'ADMIN_PASSWORD', 'SESSION_SECRET'] as const).filter((k) => !source[k]);
  try {
    return { env: loadEnv(source), issues: [], missing };
  } catch (e) {
    if (!(e instanceof EnvError)) throw e;
    const patched = {
      ...source,
      APP_PASSWORD: 'placeholder-password-not-set',
      ADMIN_PASSWORD: 'placeholder-admin-password-not-set',
      SESSION_SECRET: '0'.repeat(64),
    };
    try {
      return { env: loadEnv(patched), issues: e.issues, missing };
    } catch (e2) {
      const fallback = loadEnv({
        APP_PASSWORD: patched.APP_PASSWORD,
        ADMIN_PASSWORD: patched.ADMIN_PASSWORD,
        SESSION_SECRET: patched.SESSION_SECRET,
      });
      return { env: fallback, issues: e instanceof EnvError ? e.issues : [String(e2)], missing };
    }
  }
}

/** Load `.env` from `dir` into process.env if it exists (does not override already-set variables). */
export function loadDotEnvFile(path: string): boolean {
  try {
    process.loadEnvFile(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}
