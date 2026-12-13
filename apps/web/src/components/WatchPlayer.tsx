import type Hls from 'hls.js';
import type { ErrorData, FragBufferedData, LevelLoadedData } from 'hls.js';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { shareLink, shareUrl, type ShareOutcome } from '../lib/share';
import { api } from '../lib/api';
import { useT } from '../lib/i18n';
import {
  availableEnd,
  barZones,
  chooseEngine,
  clampSeek,
  clock,
  END_STALL_MS,
  fileFinished,
  fileOverlay,
  fileTimeline,
  INTRO_STALL_MS,
  introDone,
  introOnPlay,
  isAtEnd,
  isFinished,
  autoplay,
  captionsOn,
  CC_KEY,
  cleanCues,
  cuesKey,
  fillerAction,
  fillerLoops,
  fillerOnEnded,
  fillerSrc,
  type CaptionCue,
  type FillerStage,
  mediaEndMs,
  overlayState,
  remainingMs,
  SKIP_MS,
  skipTarget,
  type Engine,
  type IntroPhase,
} from '../lib/player';
import type { IntroInfo } from '../lib/library';

/** The ad clip for this film's format (already chosen by the page). */
export type AdInfo = IntroInfo;
import { Button } from './ui';

/**
 * The watch page player (PLAN-WATCH W5), in the layout of the owner's template (aikonic-watch-2.html): controls and
 * info over the frame above 900 px, stacked under it at <= 900 px. One component for both sources:
 * - `hls`: an episode of this app, playable while it is still being made (PLAN-PHASE3 E1-E3, REVIEW-PHASE3 1-2,
 *   REVIEW-PAGES 1): engine choice, three bar zones, "generating" / paused / stopped / failed-shot notes with Retry,
 *   the end only from the media's own end. hls.js is loaded here only, by a dynamic import.
 * - `file`: one progressive MP4 (the trailer): `video.src`, no hls.js; the end only from `ended`; a stall shows
 *   "Loading…".
 * - `none`: not playable yet; the frame shows `message`.
 * The AIKONIC intro (owner requirement 2026-12-12), when `intro` is given: the viewer's Play starts the intro in a
 * second <video> stacked over the film in the same box (so a fullscreen box stays fullscreen), while the film element
 * is unlocked and buffers; the intro's end (or an error / stall) starts the film without another click. The bar and the
 * times describe the film; seek and skip wait for it. Replay does not repeat the intro. On iPhone the native fullscreen
 * belongs to one element, so going fullscreen during the intro ends at the switch to the film.
 * No autoplay. Desktop bars auto-hide after 3 s of playing (never while a control has keyboard focus or the list is
 * open); the info block shows before the start and while paused. Notes and the end card never auto-hide.
 */
export type PlayerMedia = { availableMs: number; expectedMs: number; ended: boolean };
export type BlockedShot = { id: string; seq: number };

export type WatchSource =
  | { kind: 'hls'; episodeId: string; media: PlayerMedia; status: string; blocked: BlockedShot | null; onRetry?: (shotId: string) => void; captions?: CaptionCue[] }
  | { kind: 'file'; src: string; durationMs: number }
  | { kind: 'none'; message: ReactNode; status?: string };

export type WatchInfo = { series: string; meta: string; title: string; synopsis: string };
export type WatchListItem = { key: string; href: string; title: string; sub: string; current: boolean; image: string | null };

/**
 * `filler` (owner requirement 2026-12-12): a generated film that was still being made when the page opened. The intro
 * starts at once (sound, else muted with an Unmute button, else the big Play button), loops while nothing is ready and
 * gives way to the film as soon as its first segment is ready; it is not played again before the film.
 */
type Props = {
  source: WatchSource;
  aspect: '16:9' | '9:16';
  poster?: string | null;
  info: WatchInfo;
  items: WatchListItem[];
  intro?: IntroInfo | null;
  filler?: boolean;
  /** Title used in the share sheet (the film's own title). */
  shareTitle?: string;
  /** The looping "YOUR AD HERE" clip played after the intro while a generated film is still being made. */
  ad?: AdInfo | null;
};

type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitSetPresentationMode?: (mode: 'inline' | 'picture-in-picture' | 'fullscreen') => void;
  webkitPresentationMode?: string;
};

const SEEK_STEP_MS = 5000;
const IDLE_MS = 3000;

const Icon = ({ d }: { d: string }) => (
  <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} />
  </svg>
);
const ICON = {
  back: 'M20 12H4M11 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  back10: 'M5 7a9 9 0 1 0 7-4H8m3-2L8 3l3 3',
  fwd10: 'M19 7a9 9 0 1 1-7-4h4m-3-2l3 2-3 3',
  list: 'M3 9h13v11H3zM6 6h13v11M9 3h12v11',
  full: 'M3 8V4h5M16 4h5v4M21 16v4h-5M8 20H3v-4',
  pip: 'M3 5h18v14H3zM12 12h6v4h-6z',
  sound: 'M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12',
  share: 'M12 15V3M7 8l5-5 5 5M5 12v8h14v-8',
};

export default function WatchPlayer({ source, aspect, poster = null, info, items, intro = null, filler = false, shareTitle, ad = null }: Props) {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  // Share (DECISIONS 2026-12-12 night, item 11): the watch page link only (nothing to save); the panel says the site
  // password is needed. It lives inside the player box, so it shows in box fullscreen too.
  const [share, setShare] = useState<{ outcome: ShareOutcome; url: string } | null>(null);
  const shareField = useRef<HTMLInputElement>(null);
  const url = shareUrl(window.location.origin, location.pathname);
  const doShare = useCallback(() => {
    if (!url) return;
    const title = t('share.title', { title: shareTitle ?? info.title });
    void shareLink(navigator as unknown as Parameters<typeof shareLink>[0], { title, text: `${title}. ${t('share.note')}`, url }).then((outcome) => {
      setShare(outcome === 'cancelled' ? null : { outcome, url });
    });
  }, [url, t, shareTitle, info.title]);
  useEffect(() => {
    if (!share) return;
    if (share.outcome === 'manual') {
      shareField.current?.focus();
      shareField.current?.select();
      return;
    }
    const timer = window.setTimeout(() => setShare(null), 8000);
    return () => window.clearTimeout(timer);
  }, [share]);
  const video = useRef<WebkitVideo>(null);
  const box = useRef<HTMLDivElement>(null);
  const hls = useRef<Hls | null>(null);
  const listBtn = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const isHls = source.kind === 'hls';
  const media: PlayerMedia = source.kind === 'hls' ? source.media : { availableMs: 0, expectedMs: 0, ended: true };
  const status = source.kind === 'hls' ? source.status : 'COMPLETED';
  const blocked = source.kind === 'hls' ? source.blocked : null;
  const onRetry = source.kind === 'hls' ? source.onRetry : undefined;
  const hlsSrc = source.kind === 'hls' ? `/api/media/${source.episodeId}/hls/playlist.m3u8` : null;
  const fileSrc = source.kind === 'file' ? source.src : null;

  const [engine, setEngine] = useState<Engine | null>(null);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [userPaused, setUserPaused] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [playerAvailMs, setPlayerAvailMs] = useState(0);
  const [videoEnded, setVideoEnded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [endOfStream, setEndOfStream] = useState(false);
  const [realEndMs, setRealEndMs] = useState(0);
  const [bufferedEndMs, setBufferedEndMs] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [lastFragmentBuffered, setLastFragmentBuffered] = useState(false);
  const [stalledMs, setStalledMs] = useState(0);
  const [elDurationSec, setElDurationSec] = useState(Number.NaN);
  const [listOpen, setListOpen] = useState(false);
  const [idle, setIdle] = useState(false);
  const [pipOk, setPipOk] = useState(false);
  const introEl = useRef<WebkitVideo>(null);
  const [phase, setPhaseState] = useState<IntroPhase>('idle');
  const phaseRef = useRef<IntroPhase>('idle');
  const setPhase = useCallback((p: IntroPhase) => {
    phaseRef.current = p;
    setPhaseState(p);
  }, []);
  const playable = source.kind !== 'none';
  /** The film element exists while waiting too (filler), so a gesture (Unmute, Play) can unlock it for later. */
  const hasFilm = playable || filler;
  const introSrc = hasFilm && intro ? intro.src : null;
  const introFailed = useRef(false);
  const inIntro = phase === 'intro';
  const filmReady = source.kind === 'hls';
  // Waiting sequence (DECISIONS 2026-12-12 night, item 12): intro once, then the ad on loop, then the film. The ad is
  // only ever requested for a generated film that is still being made (`filler`); library trailers never load it.
  const [stage, setStage] = useState<FillerStage>('intro');
  const [adFailed, setAdFailed] = useState(false);
  const adSrc = filler && introSrc && ad && !adFailed ? ad.src : null;
  const overlaySrc = fillerSrc({ stage, introSrc, adSrc });
  const waitStatus = source.kind === 'none' ? (source.status ?? '') : '';
  const fillerEnded = waitStatus === 'FAILED' || waitStatus === 'CANCELLED';
  // Autoplay state: muted after a refused autoplay with sound (Unmute shows); needsTap when even muted was refused.
  const [muted, setMutedState] = useState(false);
  const mutedRef = useRef(false);
  const setMuted = useCallback((m: boolean) => {
    mutedRef.current = m;
    setMutedState(m);
  }, []);
  const [needsTap, setNeedsTap] = useState(false);
  const [fillerTried, setFillerTried] = useState(false);
  const fillerSwitched = useRef(false);
  const userPausedRef = useRef(false);
  /** The film element has its source (hls.js attached or native src): play() may be called. */
  const [attached, setAttached] = useState(false);
  const [ccOn, setCcOn] = useState(() => {
    try {
      return captionsOn(window.localStorage.getItem(CC_KEY));
    } catch {
      return true;
    }
  });
  const captions = source.kind === 'hls' ? cleanCues(source.captions) : [];
  const capKey = cuesKey(captions);
  const track = useRef<TextTrack | null>(null);

  const fileTl = source.kind === 'file' ? fileTimeline(source.durationMs, elDurationSec) : null;
  const avail = fileTl ? fileTl.availableMs : availableEnd(media.availableMs, Math.max(playerAvailMs, realEndMs));
  const expected = fileTl ? fileTl.expectedMs : Math.max(media.expectedMs, avail);

  useEffect(() => {
    const v = video.current;
    setPipOk(Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled || (v && typeof v.webkitSetPresentationMode === 'function')));
  }, [source.kind]);

  // File source: the element loads the MP4 itself (Range requests); hls.js is never loaded.
  useEffect(() => {
    const v = video.current;
    if (!v || !fileSrc) return;
    v.src = fileSrc;
    return () => {
      v.removeAttribute('src');
      v.load();
    };
  }, [fileSrc]);

  // HLS source: engine setup once per episode; hls.js and its worker come in by a dynamic import (own chunk).
  useEffect(() => {
    const v = video.current;
    if (!v || !hlsSrc) return;
    let cancelled = false;
    let cleanup: (() => void) | null = null;
    void (async () => {
      const [{ default: HlsCtor }, { default: workerUrl }] = await Promise.all([
        import('hls.js'),
        // The worker is served from our own origin: hls.js builds it from a blob: URL by default, which the CSP
        // (`script-src 'self'`) blocks. Do not loosen the CSP.
        import('hls.js/dist/hls.worker.js?url'),
      ]);
      if (cancelled) return;
      const forceNative = new URLSearchParams(window.location.search).get('player') === 'native';
      const e = chooseEngine({ mse: HlsCtor.isSupported(), nativeHls: v.canPlayType('application/vnd.apple.mpegurl') !== '', forceNative });
      setEngine(e);
      if (e === 'native') {
        v.src = hlsSrc;
        setAttached(true);
        cleanup = () => {
          v.removeAttribute('src');
          v.load();
        };
        return;
      }
      if (e !== 'hls.js') return;
      // Captions are our own text track (VTTCue): hls.js must not manage text tracks (none are in the playlist).
      const h = new HlsCtor({ workerPath: workerUrl, enableWorker: true, startPosition: 0, autoStartLoad: true, enableWebVTT: false, enableCEA708Captions: false, enableIMSC1: false });
      hls.current = h;
      let netRetries = 0;
      let mediaRecovered = false;
      let finalEndSN: number | null = null;
      let lastSNBuffered = -1;
      const checkLast = () => setLastFragmentBuffered(finalEndSN !== null && lastSNBuffered >= finalEndSN);
      h.on(HlsCtor.Events.BUFFER_EOS, () => setEndOfStream(true));
      h.on(HlsCtor.Events.LEVEL_LOADED, (_e, data: LevelLoadedData) => {
        netRetries = 0;
        setPlayerAvailMs(Math.round(data.details.totalduration * 1000));
        finalEndSN = data.details.live ? null : data.details.endSN;
        checkLast();
      });
      h.on(HlsCtor.Events.FRAG_BUFFERED, (_e, data: FragBufferedData) => {
        if (typeof data.frag.sn === 'number' && data.frag.type === 'main') lastSNBuffered = Math.max(lastSNBuffered, data.frag.sn);
        checkLast();
      });
      h.on(HlsCtor.Events.ERROR, (_e, data: ErrorData) => {
        const code = (data.response as { code?: number } | undefined)?.code;
        if (code === 401) {
          void api('GET', '/auth/me').catch(() => {}); // the normal sign-in redirect
          return;
        }
        if (!data.fatal) return;
        if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
          const wait = Math.min(30_000, 1000 * 2 ** netRetries++);
          window.setTimeout(() => h.startLoad(v.currentTime > 0 ? v.currentTime : 0), wait);
        } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          h.recoverMediaError();
        } else {
          setFailed(true);
        }
      });
      h.loadSource(hlsSrc);
      h.attachMedia(v);
      setAttached(true);
      cleanup = () => {
        h.destroy();
        hls.current = null;
        setAttached(false);
      };
    })().catch(() => setFailed(true));
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [hlsSrc]);

  // HLS: a new segment arrived while playback waited at the available end: continue unless the viewer paused.
  const prevAvail = useRef(media.availableMs);
  useEffect(() => {
    const v = video.current;
    const grew = media.availableMs > prevAvail.current;
    const waitingAt = prevAvail.current;
    prevAvail.current = media.availableMs;
    if (!isHls || !v || !grew || !started || userPaused) return;
    if (!isAtEnd(v.currentTime * 1000, waitingAt)) return;
    const timer = window.setTimeout(() => {
      if (userPaused || !video.current) return;
      if (isAtEnd(v.currentTime * 1000, waitingAt)) hls.current?.startLoad(v.currentTime);
      if (v.paused) void v.play().catch(() => {});
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [isHls, media.availableMs, started, userPaused]);

  // The end: HLS from the media itself (never the playlist sum, REVIEW-PHASE3 item 1); a file only from `ended`.
  const finished = isHls
    ? started &&
      isFinished({
        videoEnded,
        playlistEnded: media.ended,
        endOfStream: endOfStream || (engine === 'native' && media.ended),
        currentMs,
        mediaEndMs: realEndMs,
        lastFragmentBuffered,
        stalledMs,
      })
    : started && fileFinished({ videoEnded });

  // Overlay: HLS notes (generating / paused / stopped / blocked) or the file's neutral "Loading…"; the end card.
  const atEnd = started && !userPaused && (waiting ? isAtEnd(currentMs, bufferedEndMs) : isAtEnd(currentMs, avail) && currentMs >= bufferedEndMs - 100);
  const overlay: string = isHls
    ? overlayState({ atAvailableEnd: atEnd, videoEnded: finished, ended: media.ended, status, blocked: blocked !== null })
    : fileOverlay({ started, videoEnded: finished, waiting, userPaused });
  // Latch the end (a stall-based end would otherwise clear itself); Replay and a seek clear it.
  useEffect(() => {
    if (!finished) return;
    video.current?.pause();
    setVideoEnded(true);
  }, [finished]);

  const readTimeline = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (!isHls) {
      setElDurationSec(v.duration);
      return;
    }
    const ends: number[] = [];
    for (let i = 0; i < v.buffered.length; i++) ends.push(v.buffered.end(i));
    setBufferedEndMs(ends.length > 0 ? Math.round(Math.max(...ends) * 1000) : 0);
    setRealEndMs(mediaEndMs(media.ended ? v.duration : NaN, ends));
  }, [isHls, media.ended]);

  // HLS stall watch (REVIEW-PAGES item 1), only once the final playlist is known.
  useEffect(() => {
    if (!isHls || !started || !media.ended || userPaused) {
      setStalledMs(0);
      return;
    }
    let lastPos = -1;
    let since = 0;
    const timer = window.setInterval(() => {
      const v = video.current;
      if (!v) return;
      const now = performance.now();
      if (v.paused || v.seeking || v.currentTime !== lastPos) {
        lastPos = v.currentTime;
        since = now;
        setStalledMs(0);
        return;
      }
      const ms = Math.round(now - since);
      if (ms >= END_STALL_MS) {
        setCurrentMs(Math.round(v.currentTime * 1000));
        readTimeline();
      }
      setStalledMs(ms);
    }, 250);
    return () => window.clearInterval(timer);
  }, [isHls, started, media.ended, userPaused, readTimeline]);

  // Desktop auto-hide: bars fade after IDLE_MS of playing; pointer, keys, pause or the open list bring them back.
  const idleTimer = useRef<number | null>(null);
  const poke = useCallback(() => {
    setIdle(false);
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  // A note (generating, failed shot, loading) or the end card on screen keeps the bars visible too.
  const quiet = overlay === 'none' && !failed;
  useEffect(() => {
    if (!playing || listOpen || !quiet) {
      if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
      setIdle(false);
      return;
    }
    poke();
    return () => {
      if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    };
  }, [playing, listOpen, quiet, poke]);

  /** The film itself starts (or resumes). */
  const playFilm = useCallback(() => {
    const v = video.current;
    if (!v) return;
    setUserPaused(false);
    userPausedRef.current = false;
    setStarted(true);
    // Programmatic start (after the intro): sound unless the viewer is muted; a refusal goes muted (Unmute shows),
    // a second refusal leaves the Play button.
    void autoplay(v, !mutedRef.current).then((r) => {
      if (r === 'muted') setMuted(true);
      if (r === 'blocked') {
        setNeedsTap(true);
        setStarted(false);
      }
    });
  }, [setMuted]);

  const finishIntro = useCallback(() => {
    if (phaseRef.current !== 'intro') return;
    setPhase(introDone('intro'));
    introEl.current?.pause();
    playFilm();
  }, [playFilm, setPhase]);

  const play = useCallback(() => {
    const v = video.current;
    if (!v) return;
    setNeedsTap(false);
    userPausedRef.current = false;
    if (filler && !filmReady && phaseRef.current !== 'film') {
      // Waiting for the film: Play starts (or resumes) the looping intro, inside the viewer's gesture (with sound).
      const iv = introEl.current;
      if (!iv || !introSrc || introFailed.current) return;
      const p = v.play(); // unlocks the film element for its later programmatic start (Safari)
      v.pause();
      void p?.catch(() => {});
      setPhase('intro');
      setFillerTried(true);
      setUserPaused(false);
      iv.muted = mutedRef.current;
      void iv.play().catch(() => {});
      return;
    }
    if (phaseRef.current !== 'film') {
      const iv = introEl.current;
      const step = introOnPlay(phaseRef.current, Boolean(iv && introSrc && !introFailed.current));
      if (step.playIntro && iv) {
        if (phaseRef.current === 'idle') {
          // Inside the viewer's click: unlock the film element for the later programmatic play() (Safari) and let it
          // buffer during the intro. Its play/pause events are ignored while the intro runs.
          v.preload = 'auto';
          const p = v.play();
          v.pause();
          void p?.catch(() => {});
        }
        setPhase('intro');
        setUserPaused(false);
        void iv.play().catch(() => finishIntro());
        return;
      }
      setPhase(step.phase);
    }
    setUserPaused(false);
    setStarted(true);
    if (finished) {
      v.currentTime = 0;
      setCurrentMs(0);
      setVideoEnded(false);
    }
    void v.play().catch(() => {});
  }, [finished, introSrc, finishIntro, setPhase, filler, filmReady]);

  const pause = useCallback(() => {
    setUserPaused(true);
    userPausedRef.current = true;
    if (phaseRef.current === 'intro') introEl.current?.pause();
    else video.current?.pause();
  }, []);

  // An intro that does not move while it should play (network, decoder) is given up: the film starts.
  useEffect(() => {
    // While the intro is the waiting filler it loops on purpose: a stall only means "try again", never "start the film".
    if (!inIntro || userPaused || (filler && !filmReady)) return;
    let last = -1;
    let since = performance.now();
    const timer = window.setInterval(() => {
      const iv = introEl.current;
      if (!iv) return;
      if (iv.currentTime !== last) {
        last = iv.currentTime;
        since = performance.now();
      } else if (performance.now() - since >= INTRO_STALL_MS) finishIntro();
    }, 500);
    return () => window.clearInterval(timer);
  }, [inIntro, userPaused, finishIntro]);

  // Filler (owner requirement 2026-12-12): start the intro at once, loop it while nothing is ready, switch to the film
  // as soon as it can play, stop it when the film failed or was cancelled.
  const filmUp = filmReady && attached;
  const act = fillerAction({ filler, phase, filmReady: filmUp, ended: fillerEnded, tried: fillerTried || introFailed.current, stage: adSrc ? stage : undefined });
  const overlayLoops = fillerLoops({ filler, filmReady: filmUp, stage, hasAd: !!adSrc });
  /** The overlay clip ended: the intro goes on to the ad while the film is not ready, else the film starts. */
  const onOverlayEnded = useCallback(() => {
    if (phaseRef.current === 'intro' && fillerOnEnded({ filler, filmReady: filmUp, stage, hasAd: !!adSrc }) === 'ad') setStage('ad');
    else finishIntro();
  }, [filler, filmUp, stage, adSrc, finishIntro]);
  // The overlay's src is set by React (intro -> ad, or back to the intro when the ad failed): start the new clip where
  // the old one left off (same element: same unlock, same muted state). Not on mount: the filler start does that.
  const prevOverlaySrc = useRef(overlaySrc);
  useEffect(() => {
    if (prevOverlaySrc.current === overlaySrc) return;
    prevOverlaySrc.current = overlaySrc;
    const iv = introEl.current;
    if (!iv || phaseRef.current !== 'intro' || userPausedRef.current) return;
    // The same fallback chain as the filler start: sound (unless muted), else muted with Unmute; a full refusal leaves
    // the Play button (the filler's Play resumes this element).
    void autoplay(iv, !mutedRef.current).then((r) => {
      if (r === 'muted' && phaseRef.current === 'intro') setMuted(true);
    });
  }, [overlaySrc, setMuted]);
  useEffect(() => {
    const iv = introEl.current;
    if (act === 'start') {
      if (!iv || !introSrc) {
        setFillerTried(true);
        return;
      }
      setPhase('intro');
      setFillerTried(true);
      void autoplay(iv, true).then((r) => {
        if (phaseRef.current !== 'intro') return;
        if (r === 'muted') setMuted(true);
        if (r === 'blocked') {
          setPhase('idle');
          setNeedsTap(true);
        }
      });
    } else if (act === 'switch' && !fillerSwitched.current) {
      fillerSwitched.current = true;
      iv?.pause();
      if (phaseRef.current === 'intro') setPhase('film');
      else setPhase('film');
      // The viewer paused the intro: the film waits for Play; otherwise it starts now (no second intro).
      if (!userPausedRef.current && !needsTap) playFilm();
    } else if (act === 'stop') {
      iv?.pause();
      setPhase('idle');
      setPlaying(false);
    }
  }, [act, introSrc, needsTap, playFilm, setMuted, setPhase]);

  const unmute = useCallback(() => {
    setMuted(false);
    const iv = introEl.current;
    const v = video.current;
    if (iv) iv.muted = false;
    if (v) {
      v.muted = false;
      if (phaseRef.current !== 'film' && v.paused) {
        // Inside the viewer's gesture: unlock the film element too, so the film can start with sound later.
        const p = v.play();
        v.pause();
        void p?.catch(() => {});
      }
    }
  }, [setMuted]);

  // Captions: our own text track with VTTCues (rendered by the browser: inline, box fullscreen and the iPhone's native
  // fullscreen), rebuilt when new shots arrive, shown only during the film and while CC is on.
  useEffect(() => {
    const v = video.current;
    if (!v || !isHls || typeof v.addTextTrack !== 'function' || typeof VTTCue === 'undefined') return;
    if (!track.current) track.current = v.addTextTrack('captions', t('player.captions'), t.lang);
    const tr = track.current;
    for (const c of Array.from(tr.cues ?? [])) tr.removeCue(c);
    for (const c of captions) {
      const cue = new VTTCue(c.startMs / 1000, c.endMs / 1000, c.text);
      cue.line = -3; // above the control bar
      tr.addCue(cue);
    }
  }, [isHls, capKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const ccShowing = ccOn && phase === 'film';
  useEffect(() => {
    const v = video.current;
    const tr = track.current;
    if (!v || !tr) return;
    const want: TextTrackMode = ccShowing ? 'showing' : 'hidden';
    tr.mode = want;
    // Re-assert if anything (the engine, the browser menu) changes it.
    const onChange = () => {
      if (tr.mode !== want) tr.mode = want;
    };
    v.textTracks.addEventListener('change', onChange);
    return () => v.textTracks.removeEventListener('change', onChange);
  }, [ccShowing, capKey, attached]);
  const toggleCc = () => {
    setCcOn((on) => {
      try {
        window.localStorage.setItem(CC_KEY, on ? '0' : '1');
      } catch {
        /* private mode: kept for this page only */
      }
      return !on;
    });
  };

  const seek = useCallback(
    (ms: number) => {
      const v = video.current;
      if (!v || phaseRef.current === 'intro') return;
      const to = clampSeek(ms, avail);
      v.currentTime = to / 1000;
      setCurrentMs(to);
      setVideoEnded(false);
    },
    [avail],
  );

  const skip = (delta: number) => {
    const v = video.current;
    if (!v || phaseRef.current === 'intro') return;
    const to = skipTarget(currentMs, delta, avail);
    v.currentTime = to / 1000;
    setCurrentMs(to);
    setVideoEnded(false);
  };

  const fullscreen = () => {
    const v = phaseRef.current === 'intro' ? introEl.current : video.current;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (box.current?.requestFullscreen) void box.current.requestFullscreen();
    else v?.webkitEnterFullscreen?.(); // iPhone: the native player (our notes are not visible there)
  };

  const pip = () => {
    const v = phaseRef.current === 'intro' ? introEl.current : video.current;
    if (!v) return;
    const d = document as Document & { pictureInPictureElement?: Element | null; exitPictureInPicture?: () => Promise<void> };
    if (d.pictureInPictureElement) void d.exitPictureInPicture?.();
    else if (typeof v.requestPictureInPicture === 'function') void v.requestPictureInPicture().catch(() => {});
    else v.webkitSetPresentationMode?.(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  };

  const back = () => {
    // React Router keeps the in-app history index; with nothing before this page, go to My episodes.
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate('/lobby');
  };

  const closeList = (focusBtn: boolean) => {
    setListOpen(false);
    if (focusBtn) listBtn.current?.focus();
  };

  const onKey = (e: KeyboardEvent) => {
    poke();
    if (e.key === 'Escape' && listOpen) {
      e.preventDefault();
      closeList(true);
      return;
    }
    if (!hasFilm) return;
    const target = e.target as HTMLElement;
    if ((e.key === 'c' || e.key === 'C') && isHls && !target.closest('input, textarea, select')) {
      toggleCc();
      return;
    }
    const space = e.key === ' ';
    if (space && target.closest('button, a, select')) return; // controls handle Space themselves
    if (space || ((e.key === 'k' || e.key === 'K') && !target.closest('select'))) {
      e.preventDefault();
      if (playing) pause();
      else play();
    }
  };

  const onBarKey = (e: KeyboardEvent) => {
    if (inIntro) return;
    const keys: Record<string, number> = {
      ArrowLeft: currentMs - SEEK_STEP_MS,
      ArrowDown: currentMs - SEEK_STEP_MS,
      ArrowRight: currentMs + SEEK_STEP_MS,
      ArrowUp: currentMs + SEEK_STEP_MS,
      Home: 0,
      End: avail,
    };
    if (!(e.key in keys)) return;
    e.preventDefault();
    seek(keys[e.key]!);
  };

  const onBarClick = (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    seek(((e.clientX - r.left) / r.width) * expected);
  };

  const z = barZones({ expectedMs: expected, availableMs: avail, playedMs: currentMs });
  const noteText: Record<string, string> = {
    generating: t('player.generating'),
    paused: t('player.pausedEpisode'),
    stopped: t('player.stoppedEpisode'),
    loading: t('watch.loading'),
  };
  const fillerWaiting = filler && !playable;
  /** Waiting with the intro as filler: the Play/Pause button stays in the centre and the status goes to the notes. */
  const fillerControls = fillerWaiting && !fillerEnded && !!introSrc && !introFailed.current;
  return (
    <>
    <div
      ref={box}
      className={`wp ${aspect === '9:16' ? 'wp-portrait' : ''}`}
      data-idle={idle || undefined}
      data-playing={playing || undefined}
      data-started={started || undefined}
      data-ended={overlay === 'end' || undefined}
      onKeyDown={onKey}
      onPointerMove={poke}
      onPointerDown={poke}
    >
      {hasFilm ? (
        <video
          ref={video}
          className={`wp-video ${poster ? '' : 'wp-plate'}`}
          playsInline
          preload="metadata"
          poster={poster ?? undefined}
          aria-label={t('player.video')}
          onTimeUpdate={(e) => {
            setCurrentMs(Math.round(e.currentTarget.currentTime * 1000));
            readTimeline();
          }}
          onLoadedMetadata={readTimeline}
          onProgress={readTimeline}
          onWaiting={() => {
            if (phaseRef.current === 'intro') return;
            setWaiting(true);
            readTimeline();
          }}
          onPlaying={() => setWaiting(false)}
          onSeeking={() => setWaiting(false)}
          onPlay={() => {
            if (phaseRef.current !== 'intro') setPlaying(true);
          }}
          onPause={() => {
            if (phaseRef.current !== 'intro') setPlaying(false);
          }}
          onEnded={() => {
            setPlaying(false);
            setVideoEnded(true);
          }}
          onError={() => {
            if (source.kind !== 'file') return;
            // A lost session answers 401: check it, so the normal sign-in redirect runs; else say it failed.
            void api('GET', '/auth/me').then(
              () => setFailed(true),
              () => {},
            );
          }}
          onDurationChange={(e) => {
            const s = e.currentTarget.seekable;
            if (engine === 'native' && s.length > 0) setPlayerAvailMs(Math.round(s.end(s.length - 1) * 1000));
            readTimeline();
          }}
        />
      ) : (
        <div className="wp-video wp-plate" />
      )}
      {introSrc ? (
        <div className="wp-layer wp-introbox" hidden={!inIntro}>
          <video
            ref={introEl}
            className="wp-intro"
            src={overlaySrc ?? undefined}
            loop={overlayLoops}
            playsInline
            preload="metadata"
            aria-hidden="true"
            tabIndex={-1}
            onPlay={() => {
              if (phaseRef.current === 'intro') setPlaying(true);
            }}
            onPause={() => {
              if (phaseRef.current === 'intro') setPlaying(false);
            }}
            onEnded={onOverlayEnded}
            onError={() => {
              if (stage === 'ad') {
                // The ad failed to load: back to the intro, looping, as before the ad existed.
                setAdFailed(true);
                setStage('intro');
                return;
              }
              introFailed.current = true;
              if (filler && !filmReady) {
                setPhase('idle');
                setFillerTried(true);
              } else finishIntro();
            }}
          />
          {stage === 'intro' || !adSrc ? <span className="wp-intro-label">{t('watch.intro')}</span> : null}
        </div>
      ) : null}
      <div className="wp-shade" aria-hidden="true" />
      <div className="wp-layer">
        <div className="wp-top">
          <button type="button" className="ib" aria-label={t('watch.back')} onClick={back}>
            <Icon d={ICON.back} />
          </button>
          {/* Unmute lives in the top row's flex flow (REVIEW-PIPELINE re-check 4): it can only shrink into the space
              between Back and Share / Close, never lie over them. Full label, then a short one, then the icon only. */}
          {muted && (inIntro || phase === 'film') ? (
            <button type="button" className="wp-unmute" aria-label={t('player.unmute')} onClick={unmute}>
              <Icon d={ICON.sound} />
              <span className="wp-unmute-long" aria-hidden="true">{t('player.unmute')}</span>
              <span className="wp-unmute-short" aria-hidden="true">{t('player.unmuteShort')}</span>
            </button>
          ) : null}
          <div className="wp-top-right">
            {url ? (
              <button type="button" className="ib wp-sharebtn" aria-label={t('share.label')} title={t('share.label')} onClick={doShare}>
                <Icon d={ICON.share} />
                <span className="wp-sharetext">{t('share.button')}</span>
              </button>
            ) : null}
            <Link to="/lobby" className="ib" aria-label={t('watch.close')}>
              <Icon d={ICON.close} />
            </Link>
          </div>
        </div>
        {playable || fillerControls ? (
          <div className="wp-mid">
            <button type="button" className="ib wp-skip" aria-label={t('watch.back10')} onClick={() => skip(-SKIP_MS)} disabled={!started}>
              <Icon d={ICON.back10} />
              <span aria-hidden="true">10</span>
            </button>
            <button type="button" className="wp-play" aria-label={playing ? t('player.pause') : t('player.play')} onClick={playing ? pause : play}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l14 8-14 8z'} />
              </svg>
            </button>
            <button type="button" className="ib wp-skip" aria-label={t('watch.fwd10')} onClick={() => skip(SKIP_MS)} disabled={!started}>
              <Icon d={ICON.fwd10} />
              <span aria-hidden="true">10</span>
            </button>
          </div>
        ) : null}
        {source.kind === 'none' && !fillerControls ? <div className="wp-message">{source.message}</div> : null}
        <div className="wp-notes" aria-live="polite">
          {started && (overlay === 'generating' || overlay === 'paused' || overlay === 'stopped' || overlay === 'loading') ? (
            <p className="player-note">
              {overlay === 'generating' ? <span className="player-pulse" aria-hidden="true" /> : null}
              {noteText[overlay]}
            </p>
          ) : null}
          {overlay === 'blocked' && started && blocked ? (
            <div className="player-note player-note-bad" role="alert">
              <span>{t('player.blocked', { n: blocked.seq })}</span>
              {onRetry ? (
                <Button variant="ghost" className="player-retry" onClick={() => onRetry(blocked.id)}>
                  {t('episode.retryShot', { n: blocked.seq })}
                </Button>
              ) : null}
            </div>
          ) : null}
          {failed || engine === 'none' ? <p className="player-note tone-bad">{t('player.error')}</p> : null}
        </div>
        {overlay === 'end' ? (
          <div className="wp-end">
            <p className="h2">{t('player.endTitle')}</p>
            <Button className="mt-3" onClick={play}>
              {t('player.replay')}
            </Button>
          </div>
        ) : null}
      </div>
      {/* The intro-filler waiting note: outside the controls layer so it never lies over Play or Unmute
          (REVIEW-PIPELINE re-check 3). Phones: below the picture; wide and full screen: between the top and Play. */}
      <div className="wp-share" aria-live="polite">
        {share ? (
          <div className="wp-share-panel" role="status">
            <p>{share.outcome === 'copied' ? t('share.copied') : share.outcome === 'manual' ? t('share.manual') : t('share.note')}</p>
            {share.outcome === 'manual' ? (
              <input ref={shareField} className="wp-share-field" readOnly value={share.url} aria-label={t('share.linkLabel')} onFocus={(e) => e.currentTarget.select()} />
            ) : null}
            <button type="button" className="btn btn-ghost wp-share-close" onClick={() => setShare(null)}>
              {t('share.close')}
            </button>
          </div>
        ) : null}
      </div>
      <div className="wp-wait" aria-live="polite">
        {source.kind === 'none' && fillerControls ? <div className="player-note wp-wait-note">{source.message}</div> : null}
      </div>
      {playable ? (
        <div className="wp-bar">
          <span className="wp-time">{clock(currentMs)}</span>
          <div
            className="wp-seek"
            role="slider"
            tabIndex={0}
            aria-disabled={inIntro || undefined}
            aria-label={t('player.seek')}
            aria-valuemin={0}
            aria-valuemax={Math.round(expected / 1000)}
            aria-valuenow={Math.round(currentMs / 1000)}
            aria-valuetext={t('player.position', { cur: clock(currentMs), avail: clock(avail), total: clock(expected) })}
            onKeyDown={onBarKey}
            onClick={onBarClick}
          >
            <span className="wp-track">
              <span className="bar-played" style={{ width: `${z.played * 100}%` }} />
              <span className="bar-available" style={{ width: `${z.available * 100}%` }} />
              <span className="bar-generating" style={{ width: `${z.generating * 100}%` }} />
              <span className="wp-knob" style={{ left: `${z.played * 100}%` }} />
            </span>
          </div>
          <span className="wp-time">{t('watch.remaining', { t: clock(remainingMs(currentMs, expected)) })}</span>
          <button
            ref={listBtn}
            type="button"
            className="ib"
            aria-label={t('watch.list')}
            aria-expanded={listOpen}
            aria-controls={listId}
            onClick={() => setListOpen((v) => !v)}
          >
            <Icon d={ICON.list} />
          </button>
          {isHls ? (
            <button type="button" className="ib wp-cc" aria-label={t('player.captions')} aria-pressed={ccOn} onClick={toggleCc}>
              <span aria-hidden="true">{t('player.cc')}</span>
            </button>
          ) : null}
          <button type="button" className="ib" aria-label={t('player.fullscreen')} onClick={fullscreen}>
            <Icon d={ICON.full} />
          </button>
          {pipOk ? (
            <button type="button" className="ib" aria-label={t('watch.pip')} onClick={pip}>
              <Icon d={ICON.pip} />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="wp-info">
        <p className="wp-series">{info.series}</p>
        <p className="wp-meta">{info.meta}</p>
        <h1>{info.title}</h1>
        {info.synopsis ? <p className="wp-synopsis">{info.synopsis}</p> : null}
      </div>
      <div id={listId} className="wp-list" hidden={!listOpen}>
        <p className="wp-list-title">{t('watch.list')}</p>
        <ul>
          {items.map((i) => (
            <li key={i.key}>
              <Link to={i.href} aria-current={i.current ? 'true' : undefined} onClick={() => closeList(false)}>
                {i.image ? <img src={i.image} alt="" width={72} height={41} loading="lazy" decoding="async" /> : <span className="wp-thumb" aria-hidden="true" />}
                <span>
                  {i.title}
                  <small>{i.sub}</small>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
      {isHls ? (
        <ul className="player-legend wp-legend">
          <li>
            <span className="swatch bar-played" aria-hidden="true" /> {t('player.legendPlayed')}
          </li>
          <li>
            <span className="swatch bar-available" aria-hidden="true" /> {t('player.legendAvailable')}
          </li>
          <li>
            <span className="swatch bar-generating" aria-hidden="true" /> {t('player.legendGenerating')}
          </li>
        </ul>
      ) : null}
    </>
  );
}
