import type { Character, ShotSpec, StyleBible } from '../../screenplay/schema';
import { MCP_PRICES } from '../../cost/prices';
import { MCP_MODELS } from '../../quality';

/**
 * Magnific MCP tool names and arguments (DECISIONS 2026-12-12 late evening). Parameter names were read from the tool
 * schemas on 2026-12-12 (schemas only, no tool was called) and match the first real test; [unverified] for anything the
 * test did not exercise (batching several tools in one call, `creations_wait` on several ids). Images: Google Nano
 * Banana 2 Lite since 2026-12-13 (several `references` of type `image`, checked with simulate_cost only).
 */
export const MCP_SERVER_URL = 'https://mcp.magnific.com';
export const MCP_CONFIG = { mcpServers: { magnific: { type: 'http', url: MCP_SERVER_URL } } } as const;

export const TOOL = {
  image: 'mcp__magnific__images_generate',
  video: 'mcp__magnific__video_generate',
  voice: 'mcp__magnific__audio_tts',
  sfx: 'mcp__magnific__audio_sfx_generate',
  lipsync: 'mcp__magnific__video_speak',
  wait: 'mcp__magnific__creations_wait',
  get: 'mcp__magnific__creations_get',
} as const;
export type McpOp = Exclude<keyof typeof TOOL, 'wait' | 'get'>;

/** Hosts a result URL may come from (https only; subdomains allowed). */
export const DOWNLOAD_HOSTS = ['cdnpk.net', 'magnific.com', 'freepik.com'] as const;

export const SFX_PROMPT_MAX = 450;

/** Romanian ElevenLabs voices on Magnific (ids from the voice catalog, DECISIONS 2026-12-12). */
export const VOICES = {
  male: { older: 189, adult: 187, young: 190 },
  female: [1197, 1460, 196, 194, 845, 1133],
  /** Narrator (voice-over): Mihai Stoica, middle aged. */
  narrator: 189,
} as const;

/**
 * One stable voice per character: an explicit numeric `voiceId` wins; otherwise gender/age (from the trailer writer, or
 * guessed from the description) pick from the table, rotating by character order so two characters rarely share one.
 */
export function voiceFor(c: Character | undefined, index: number): number {
  if (c?.voiceId && /^\d+$/.test(c.voiceId)) return Number(c.voiceId);
  const d = c?.visualDescription.toLowerCase() ?? '';
  const female = c?.gender ? c.gender === 'female' : /\b(woman|girl|female|she|her|lady|mother|grandmother|femeie|fat[aă])\b/.test(d);
  const age = c?.ageGroup ?? (/\b(old|elderly|grey|gray|6\d|7\d|8\d|grandfather|grandmother)\b/.test(d) ? 'older' : /\b(young|teen|boy|girl|1\d|2\d)\b/.test(d) ? 'young' : 'adult');
  if (female) return VOICES.female[index % VOICES.female.length]!;
  const pick = VOICES.male[age];
  // Keep the narrator's voice for the narrator when possible.
  return pick === VOICES.narrator && index > 0 ? VOICES.male.adult : pick;
}

const style = (sb: StyleBible | null | undefined) =>
  sb ? ` Style: palette ${sb.palette}; lenses ${sb.lenses}; lighting ${sb.lighting}.` : '';

export function refImagePrompt(c: Character, sb: StyleBible | null | undefined): string {
  return `Character reference, one person only, head and shoulders, three-quarter view facing the camera, mouth visible and closed, neutral expression, plain dark background. ${c.visualDescription}.${style(sb)}`;
}

/** One reference image of a start frame: the character it shows and its Magnific creation id. */
export type CharacterRef = { characterId: string; name: string; identifier: string };

/**
 * Start-frame prompt: the shot's prompt plus the full visual description of every character in frame, verbatim. When
 * references are sent, it says which reference image is which person, in exactly the order sent, and that the
 * references only fix face, hair and outfit. A character without an image is described in words only and gets no
 * number. Without references (e.g. the retry after a refusal) no reference number is mentioned.
 */
export function startFramePrompt(spec: ShotSpec, characters: Character[], sb: StyleBible | null | undefined, refs: CharacterRef[] = []): string {
  const cast = spec.characters
    .map((id) => characters.find((c) => c.id === id))
    .filter((c): c is Character => !!c)
    .map((c) => `${c.name}: ${c.visualDescription}`);
  const refText = refs.length
    ? `${refs.map((r, i) => `Reference image ${i + 1} is ${r.name}`).join(', ')}. Use the reference images only for each person's face, hair and outfit, not for the background, framing or pose.`
    : '';
  return [spec.startFramePrompt, spec.framingNote, cast.length ? `Characters: ${cast.join(' | ')}` : '', refText, style(sb).trim()]
    .filter(Boolean)
    .join(' ');
}

/**
 * Google Nano Banana 2 Lite (`imagen-nano-banana-2-lite`) takes several references (simulate_cost accepted 9 on
 * 2026-12-13; the tool-wide maximum is 12). The app sends at most 8: one per character in frame that has an image.
 * (Flux 1.1 took only one: "Model `flux-pro-plus` takes at most 1 references", the first real film, 2026-12-12.)
 */
export const MAX_IMAGE_REFS = 8;

/** The shot's primary character (first reference, first to get an image): the speaker of a dialogue shot, else the first in frame. */
export function primaryCharacterId(spec: Pick<ShotSpec, 'kind' | 'characters' | 'dialogue'>): string | undefined {
  const speaker = spec.kind === 'dialogue' ? spec.dialogue[0]?.characterId : undefined;
  return speaker && spec.characters.includes(speaker) ? speaker : (spec.characters[0] ?? speaker);
}

/** Characters a start frame shows (and waits for): the primary one first, then the others in frame order, no duplicates. */
export function frameCharacterIds(spec: Pick<ShotSpec, 'kind' | 'characters' | 'dialogue'>): string[] {
  const main = primaryCharacterId(spec);
  return [...new Set(main ? [main, ...spec.characters] : spec.characters)];
}

/**
 * The reference images of a start frame: every character in frame that has an image and is a known character, the
 * primary one first, then frame order; no duplicate character or identifier; at most MAX_IMAGE_REFS. The same list
 * feeds the tool arguments and the prompt numbering, so they always match.
 */
export function imageRefsFor(
  spec: Pick<ShotSpec, 'kind' | 'characters' | 'dialogue'>,
  charRefs: Record<string, string> | undefined,
  characters: Pick<Character, 'id' | 'name'>[],
): CharacterRef[] {
  if (!charRefs) return [];
  const out: CharacterRef[] = [];
  for (const id of frameCharacterIds(spec)) {
    const identifier = charRefs[id];
    const c = characters.find((x) => x.id === id);
    if (!identifier || !c || out.some((r) => r.identifier === identifier)) continue;
    out.push({ characterId: id, name: c.name, identifier });
    if (out.length >= MAX_IMAGE_REFS) break;
  }
  return out;
}

/** `references` of type `image` keep a person consistent (`style` copies the look, `character` is for library assets only). */
export function imageArgs(prompt: string, aspect: string, imageRefs: string[] = []): Record<string, unknown> {
  return {
    prompt,
    mode: MCP_MODELS.image,
    aspectRatio: aspect,
    count: 1,
    ...(imageRefs.length ? { references: imageRefs.slice(0, MAX_IMAGE_REFS).map((identifier) => ({ type: 'image', identifier })) } : {}),
  };
}

/**
 * Appended to EVERY video motion prompt (the first real film: glasses taken off, a nose scratched, then two pairs of
 * glasses): the video model keeps the start frame's people and props as they are.
 */
export const MOTION_CONSISTENCY =
  'Keep every person, face, outfit, accessory and prop exactly as in the start frame for the whole clip: one simple action only; hands stay away from the face; nobody puts on, takes off or touches glasses, hats, masks or jewellery; nothing appears, disappears or duplicates.';

/** Motion prompt of a shot; dialogue shots ask for speech to camera with the mouth visible (lip-sync follows). */
export function motionPrompt(spec: ShotSpec): string {
  const speaking = spec.kind === 'dialogue' ? ' The character speaks to the camera with natural small head movement; the mouth stays fully visible.' : '';
  const base = `${spec.videoMotionPrompt.trim()}${speaking}`;
  return `${base}${/[.!?]$/.test(base) ? '' : '.'} ${MOTION_CONSISTENCY}`;
}

export function videoArgs(prompt: string, durationSec: number, startRef: string, aspect: string): Record<string, unknown> {
  return {
    slug: MCP_MODELS.video,
    prompt,
    duration: durationSec,
    resolution: '720p',
    aspectRatio: aspect,
    keyframes: { start: { type: 'image', url: startRef } },
    withSoundEffects: false,
  };
}

export function voiceArgs(text: string, voiceId: number): Record<string, unknown> {
  return { text, model: MCP_MODELS.voice, voiceId };
}

export function sfxArgs(prompt: string, durationSec: number): Record<string, unknown> {
  return { prompt: prompt.slice(0, SFX_PROMPT_MAX), durationSeconds: Math.max(1, Math.min(30, Math.round(durationSec))) };
}

export function lipsyncArgs(videoRef: string, voiceRef: string): Record<string, unknown> {
  return { videoUrl: videoRef, audioUrl: voiceRef, mode: MCP_MODELS.lipsync };
}

/** Generating tools: a call to any of these can cost credits. */
export const GENERATING_TOOLS: ReadonlySet<string> = new Set([TOOL.image, TOOL.video, TOOL.voice, TOOL.sfx, TOOL.lipsync]);

/** Price assumed for a call nobody asked for (an unknown tool, or one outside the price table). */
export const UNKNOWN_CALL_CREDITS = 1000;

/**
 * Worst-case credits of one tool call as the model actually issued it (used to book calls the app did not ask for,
 * after a guard violation): the price table applied to the call's own arguments, doubled for anything above the
 * default quality; free read tools cost 0.
 */
export function estimateToolCall(name: string, input: Record<string, unknown>): number {
  const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  switch (name) {
    case TOOL.image:
      return MCP_PRICES.imageNanoBanana2Lite.value * n(input.count, 1) * 2;
    case TOOL.video:
      return MCP_PRICES.videoVeo31Lite720p.value * n(input.duration, 30) * (input.resolution === '720p' && input.slug === MCP_MODELS.video ? 1 : 3);
    case TOOL.voice:
      return Math.ceil(String(input.text ?? '').length * MCP_PRICES.voiceElevenV4.value) + 50;
    case TOOL.sfx:
      return MCP_PRICES.sfx.value * n(input.durationSeconds, 30);
    case TOOL.lipsync:
      return MCP_PRICES.lipsyncLatentsync.value * 30;
    case TOOL.wait:
    case TOOL.get:
      return 0;
    default:
      return name.startsWith('mcp__magnific__') || name.startsWith('mcp__') ? UNKNOWN_CALL_CREDITS : 0;
  }
}
