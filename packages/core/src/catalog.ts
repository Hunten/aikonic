/**
 * Wizard choices (SPEC stage 1). Only stable ids live here; the labels are UI text in the web dictionaries
 * (apps/web/src/lib/i18n: `genre.<id>`, `style.<id>`, `duration.<value>`, `lang.<id>`, `aspect.<id>`).
 */
export const GENRES = [
  { id: 'sci-fi' },
  { id: 'thriller' },
  { id: 'comedy' },
  { id: 'drama' },
  { id: 'horror' },
  { id: 'fantasy' },
  { id: 'documentary' },
] as const;

export const VISUAL_STYLES = [
  { id: 'cinematic-35mm' },
  { id: 'neo-noir' },
  { id: 'anime' },
  { id: 'stylized-3d' },
  { id: 'vintage-vhs' },
] as const;

/** DECISIONS 2026-12-12 "trailere de 60 s": every new film is a 60-second trailer (600 s stays readable for old rows). */
export const DURATIONS = [{ value: 60 }] as const;

export const LANGUAGES = [{ id: 'ro' }, { id: 'en' }] as const;

export const ASPECTS = [{ id: '16:9' }, { id: '9:16' }] as const;

export const PROMPT_MIN = 10;
export const PROMPT_MAX = 600;
