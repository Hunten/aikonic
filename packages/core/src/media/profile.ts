/** HLS output profile (PLAN section 14, PLAN-PHASE3 A3): H.264 yuv420p, 24 fps, GOP 48, AAC 48 kHz stereo. */
export type MediaProfile = { width: number; height: number; fps: number; gop: number };

export const FPS = 24;
export const GOP = 48;

export function profileFor(aspect: '16:9' | '9:16'): MediaProfile {
  return aspect === '9:16' ? { width: 720, height: 1280, fps: FPS, gop: GOP } : { width: 1280, height: 720, fps: FPS, gop: GOP };
}

/** Small profile for tests (same fps and GOP, fewer pixels). */
export const TEST_PROFILE: MediaProfile = { width: 320, height: 180, fps: FPS, gop: GOP };
