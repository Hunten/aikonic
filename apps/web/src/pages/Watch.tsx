import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { MoreToWatch } from '../components/MoreToWatch';
import { ErrorText, Footer } from '../components/ui';
import type { WatchInfo, WatchListItem, WatchSource } from '../components/WatchPlayer';
import { api, type EpisodeListItem, type EpisodeWatchDetail } from '../lib/api';
import { errorText } from '../lib/errors';
import { useT, useTitle, type T } from '../lib/i18n';
import { adFor, fetchLibraryAll, libraryFileUrl, moreToWatch, type AdInfo, type Current, type IntroInfo, type LibraryApiItem } from '../lib/library';
import { fillerFor } from '../lib/player';

import { useEventStream, useThrottled } from '../lib/sse';
import { cancelTokenFor, forgetCancelToken } from '../lib/cancelWait';
import { canCancelWait, waitingKey } from '../lib/waiting';
import { durationText } from './Lobby';

/** The player is its own lazy chunk; hls.js is a further dynamic import inside it, for episodes only. */
const WatchPlayer = lazy(() => import('../components/WatchPlayer'));

/** List panel: what can really be played (library items + own playable episodes), current one marked. */
function listItems(t: T, library: LibraryApiItem[], episodes: EpisodeListItem[], current: Current): WatchListItem[] {
  return moreToWatch({ library, episodes, current, lang: t.lang }).flatMap((r): WatchListItem[] => {
    if (r.kind === 'library') {
      const item = library.find((i) => `l:${i.slug}` === r.key);
      return [{ key: r.key, href: r.href, title: r.title, sub: `${t('more.trailer')} · ${r.sub}`, current: r.current, image: item?.hasBackdrop ? libraryFileUrl(item.slug, 'backdrop.avif') : null }];
    }
    if (r.kind === 'own') return [{ key: r.key, href: r.href, title: r.title, sub: `${t('more.own')} · ${durationText(t, r.targetSec)}`, current: r.current, image: r.image }];
    return [];
  });
}

function useWatchData() {
  const [library, setLibrary] = useState<LibraryApiItem[] | null>(null);
  const [intro, setIntro] = useState<IntroInfo | null>(null);
  const [ad, setAd] = useState<AdInfo | null>(null);
  const [episodes, setEpisodes] = useState<EpisodeListItem[] | null>(null);
  useEffect(() => {
    void fetchLibraryAll().then((r) => {
      setIntro(r.intro);
      setAd(r.ad);
      setLibrary(r.items);
    });
    api<{ episodes: EpisodeListItem[] }>('GET', '/episodes')
      .then((r) => setEpisodes(r.episodes))
      .catch(() => setEpisodes([]));
  }, []);
  return { library, episodes, intro, ad };
}

type StageProps = { source: WatchSource; aspect: '16:9' | '9:16'; poster: string | null; info: WatchInfo; items: WatchListItem[]; playerKey: string; intro: IntroInfo | null; filler?: boolean; shareTitle: string; ad?: IntroInfo | null };
function Stage({ source, aspect, poster, info, items, playerKey, intro, filler = false, shareTitle, ad = null }: StageProps) {
  const t = useT();
  return (
    <Suspense fallback={<p className="muted wp-fallback">{t('player.loading')}</p>}>
      <WatchPlayer key={playerKey} source={source} aspect={aspect} poster={poster} info={info} items={items} intro={intro} filler={filler} shareTitle={shareTitle} ad={filler ? ad : null} />
    </Suspense>
  );
}

type WatchData = { library: LibraryApiItem[]; episodes: EpisodeListItem[]; intro: IntroInfo | null; ad: AdInfo | null };

function EpisodeWatch({ id, library, episodes, intro, ad }: { id: string } & WatchData) {
  const t = useT();
  const [d, setD] = useState<EpisodeWatchDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => {
    api<EpisodeWatchDetail>('GET', `/episodes/${id}`)
      .then((r) => {
        setD(r);
        setError(null);
      })
      .catch((e: unknown) => setError(e));
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  const refresh = useThrottled(load, 300);
  useEventStream(`/episodes/${id}/events`, d?.lastEventId ?? null, refresh);
  useTitle(d ? (d.episode.title ?? t('episode.untitled')) : t('episode.untitled'));
  const retryShot = useCallback(
    (sid: string) => {
      api('POST', `/shots/${sid}/retry`)
        .then(load)
        .catch((e: unknown) => setError(e));
    },
    [load],
  );
  // Filler (owner requirement 2026-12-12): decided ONCE, from the first answer: a film that could not play yet and was
  // still being made gets the intro at once as waiting filler; a film that can already play keeps Play -> intro -> film.
  const fillerRef = useRef<boolean | null>(null);
  if (d && fillerRef.current === null) {
    fillerRef.current = fillerFor({ canPlay: d.episode.playable && d.media.segments > 0, status: d.episode.status, hasIntro: intro !== null });
  }
  const current: Current = { kind: 'own', id };
  const items = useMemo(() => listItems(t, library, episodes, current), [t, library, episodes, id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Cancel while waiting for approval: only this browser (token from the creation), only in that state.
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<unknown>(null);
  const token = cancelTokenFor(id);
  const cancelWait = useCallback(() => {
    if (!token) return;
    setCancelling(true);
    setCancelError(null);
    api('POST', `/episodes/${id}/cancel`, { token })
      .then(() => {
        forgetCancelToken(id);
        load();
      })
      .catch((err: unknown) => setCancelError(err))
      .finally(() => setCancelling(false));
  }, [id, token, load]);

  if (!d) {
    return error ? (
      <div className="watch-missing">
        <ErrorText>{errorText(t, error)}</ErrorText>
        <Link to="/" className="btn mt-4">
          {t('watch.home')}
        </Link>
      </div>
    ) : (
      <p className="muted">{t('common.loading')}</p>
    );
  }
  const e = d.episode;
  const paused = e.status.startsWith('PAUSED_');
  const blocked = e.status === 'GENERATING' || paused ? (d.blocked ?? null) : null;
  const canPlay = e.playable && d.media.segments > 0;
  const waitKey = waitingKey(e.status, e.resumeStatus);
  const message = blocked
    ? t('episode.blocked', { n: blocked.seq })
    : e.playable
      ? t('player.noMedia')
      : waitKey === 'episode.notPlayable'
        ? t('episode.notPlayable', { sec: Math.round(d.media.thresholdMs / 1000), ready: Math.round(d.media.availableMs / 1000) })
        : e.status === 'FAILED' && e.errorCode
          ? `${t.dyn(`fail.${e.errorCode}`, t('fail.generic'))}. ${t(waitKey)}`
          : t(waitKey);
  const showCancel = !canPlay && canCancelWait(e.status, token);
  const source: WatchSource = canPlay
    ? { kind: 'hls', episodeId: id, media: d.media, status: e.status, blocked, onRetry: d.shotRetry === false ? undefined : retryShot, captions: d.captions }
    : {
        kind: 'none',
        status: e.status,
        message: (
          <>
            <p className={blocked || e.status === 'FAILED' ? 'tone-bad' : ''}>{message}</p>
            {showCancel ? (
              <button type="button" className="btn btn-ghost mt-3" onClick={cancelWait} disabled={cancelling}>
                {cancelling ? t('wait.cancelling') : t('wait.cancel')}
              </button>
            ) : null}
            {cancelError ? <ErrorText>{errorText(t, cancelError)}</ErrorText> : null}
          </>
        ),
      };
  const info: WatchInfo = {
    series: t('more.own'),
    meta: t('watch.ownMeta', { genre: t.dyn(`genre.${e.genre}`, e.genre), length: durationText(t, e.targetSec), aspect: e.aspect }),
    title: e.title ?? t('episode.untitled'),
    synopsis: e.prompt,
  };
  return (
    <>
      <Stage
        source={source}
        aspect={e.aspect}
        poster={null}
        info={info}
        items={items}
        playerKey={`e:${id}`}
        intro={intro}
        filler={fillerRef.current ?? false}
        shareTitle={info.title}
        ad={adFor(ad, e.aspect)}
      />
      <ErrorText>{error ? errorText(t, error) : null}</ErrorText>
    </>
  );
}

function LibraryWatch({ slug, library, episodes, intro }: { slug: string } & WatchData) {
  const t = useT();
  const item = library.find((i) => i.slug === slug) ?? null;
  const texts = item ? item.texts[t.lang] : null;
  useTitle(texts ? texts.title : t('watch.notFound'));
  const current: Current = { kind: 'library', slug };
  const items = useMemo(() => listItems(t, library, episodes, current), [t, library, episodes, slug]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!item || !texts) {
    return (
      <div className="watch-missing">
        <h1 className="h1">{t('watch.notFound')}</h1>
        <Link to="/" className="btn mt-4">
          {t('watch.home')}
        </Link>
      </div>
    );
  }
  return (
    <Stage
      source={{ kind: 'file', src: libraryFileUrl(item.slug, 'video.mp4'), durationMs: item.durationMs }}
      aspect={item.width >= item.height ? '16:9' : '9:16'}
      poster={item.hasBackdrop ? libraryFileUrl(item.slug, 'backdrop.avif') : null}
      info={{ series: texts.title, meta: texts.meta, title: texts.episode, synopsis: texts.synopsis }}
      items={items}
      playerKey={`l:${slug}`}
      intro={intro}
      shareTitle={texts.title}
    />
  );
}

/** `/watch/e/:episodeId` and `/watch/l/:slug` (PLAN-WATCH W5): the player, then "More to watch". */
export function WatchPage({ kind }: { kind: 'episode' | 'library' }) {
  const t = useT();
  const { episodeId = '', slug = '' } = useParams();
  const { library, episodes, intro, ad } = useWatchData();
  const current: Current = kind === 'episode' ? { kind: 'own', id: episodeId } : { kind: 'library', slug };
  return (
    <>
      <main id="main" tabIndex={-1} className="watch">
        {library === null || episodes === null ? (
          <p className="muted">{t('common.loading')}</p>
        ) : kind === 'episode' ? (
          // keyed: another film gets fresh state (its own filler decision, no stale detail)
          <EpisodeWatch key={episodeId} id={episodeId} library={library} episodes={episodes} intro={intro} ad={ad} />
        ) : (
          <LibraryWatch slug={slug} library={library} episodes={episodes} intro={intro} ad={null} />
        )}
        <MoreToWatch current={current} library={library} episodes={episodes} />
      </main>
      <Footer concepts />
    </>
  );
}
