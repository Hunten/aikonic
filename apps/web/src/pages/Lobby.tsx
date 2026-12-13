import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { Badge, ErrorText, FlipCard, Footer, TplHero } from '../components/ui';
import { api, type EpisodeListItem } from '../lib/api';
import { episodeCard, fetchLibrary, libraryFileUrl, libraryHref, libraryShelf, type LibraryApiItem } from '../lib/library';
import { errorText } from '../lib/errors';
import { useT, useTitle, type T } from '../lib/i18n';
import { episodeStatusLabel, episodeTone } from '../lib/labels';
import { useEventStream, useThrottled } from '../lib/sse';

type ListResponse = { episodes: EpisodeListItem[]; queue: string[]; runnerPaused: boolean; lastEventId: number };

const IN_SLOT = new Set(['SCRIPTING', 'AWAITING_COST_CONFIRM', 'GENERATING']);

function slotOf(e: EpisodeListItem): boolean {
  return IN_SLOT.has(e.status) || (e.status.startsWith('PAUSED_') && e.resumeStatus !== null && IN_SLOT.has(e.resumeStatus));
}

/**
 * A failed shot that needs the viewer (REVIEW-PAGES item 4): the episode is still being made (or paused while it
 * holds the slot), so the film and the queue wait for a Retry. A FAILED / CANCELLED episode already says so itself.
 */
export function needsShotRetry(e: Pick<EpisodeListItem, 'status' | 'shotsFailed'>): boolean {
  return e.shotsFailed > 0 && e.status !== 'FAILED' && e.status !== 'CANCELLED' && e.status !== 'COMPLETED';
}

/** The Library empty text only once everything is loaded and there is nothing at all to show (no queue texts). */
export function libraryEmptyKey(loaded: boolean, count: number): 'lobby.libraryEmpty' | null {
  return loaded && count === 0 ? 'lobby.libraryEmpty' : null;
}

export function durationText(t: T, sec: number): string {
  return sec >= 60 ? t('unit.min', { n: Math.round(sec / 60) }) : t('unit.sec', { n: sec });
}

function Progress({ e }: { e: EpisodeListItem }) {
  const t = useT();
  if (e.shotsTotal === 0) return null;
  const pct = Math.round((e.shotsReady / e.shotsTotal) * 100);
  return (
    <div className="tile-progress">
      <div className="progress-track" aria-hidden="true">
        <div className="progress-bar" style={{ width: `${pct}%` }} />
      </div>
      <p>
        {t('lobby.shotsReady', { ready: e.shotsReady, total: e.shotsTotal })}
        {e.shotsFailed > 0 ? t('lobby.shotsFailed', { n: e.shotsFailed }) : ''}
      </p>
    </div>
  );
}

/** Glow position of the poster tile, stable per episode (the template's `20 + i*37 % 65` from the id). */
export function glowX(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${20 + ((h % 97) * 37) % 65}%`;
}

/**
 * A shared film of the library (the Vlad film first) as the same poster tile: its poster art on the front (the title is
 * drawn in it), synopsis and Watch on the back. Without a poster, the red-glow tile with the title.
 */
function LibraryCard({ i }: { i: LibraryApiItem }) {
  const t = useT();
  const x = i.texts[t.lang];
  const kind = i.kind === 'trailer' ? t('more.trailer') : t('lobby.film');
  return (
    <FlipCard
      className="tile tile-lib"
      style={{ '--x': glowX(i.slug) } as CSSProperties}
      front={
        <>
          {i.hasPoster ? <img className="f-img" src={libraryFileUrl(i.slug, 'poster.avif')} alt="" width={480} height={720} loading="lazy" decoding="async" /> : null}
          <div className="tile-top">
            <span className="tile-chip">{kind}</span>
          </div>
          <h3 className={i.hasPoster ? 'sr-only' : 'tile-title'}>{x.title}</h3>
        </>
      }
      back={
        <>
          <p className="k-title" aria-hidden="true">
            {x.title}
          </p>
          <p className="tile-meta">{x.episode}</p>
          <p className="tile-prompt">{x.synopsis}</p>
          <Link to={libraryHref(i.slug)} className="btn tile-open">
            {t('watch.open')}
            <span className="sr-only">: {x.title}</span>
          </Link>
        </>
      }
    />
  );
}

/**
 * Episode as the template's poster tile (red glow, Anton title) that flips to its details: hover, keyboard focus on
 * its "Open episode" link (the only tab stop), or a tap. Status, progress and the playable hint stay on the front.
 */
function EpisodeCard({ e }: { e: EpisodeListItem }) {
  const t = useT();
  // Long prompts are clamped by CSS, not cut mid-word.
  const title = e.title ?? e.prompt;
  const card = episodeCard(e);
  return (
    <FlipCard
      className="tile"
      style={{ '--x': glowX(e.id) } as CSSProperties}
      front={
        <>
          {/* Card picture (owner requirement 2026-12-12): the film's first good frame, as soon as it exists. */}
          {card ? <img className="f-img" src={card} alt="" width={480} height={720} loading="lazy" decoding="async" /> : null}
          <div className="tile-top">
            <Badge tone={episodeTone(e.status)}>{episodeStatusLabel(t, e.status)}</Badge>
            {e.playable && e.status !== 'COMPLETED' ? <span className="tile-chip tone-ok">{t('lobby.playable')}</span> : null}
            {needsShotRetry(e) ? <span className="tile-chip tile-chip-bad tone-bad">{t('lobby.shotFailedChip')}</span> : null}
          </div>
          <h3 className="tile-title">{title}</h3>
          <p className="tile-meta">
            {durationText(t, e.targetSec)} · {e.aspect}
          </p>
          <Progress e={e} />
        </>
      }
      back={
        <>
          <p className="k-title" aria-hidden="true">
            {title}
          </p>
          <p className="tile-prompt">{e.prompt}</p>
          <p className="tile-meta">{t('lobby.created', { date: new Date(e.createdAt).toLocaleString(t.locale) })}</p>
          {e.playable ? (
            <Link to={`/watch/e/${e.id}`} className="btn tile-open">
              {t('watch.open')}
              <span className="sr-only">: {title}</span>
            </Link>
          ) : null}
        </>
      }
    />
  );
}

export function LobbyPage() {
  const t = useT();
  useTitle(t('lobby.title'));
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => {
    api<ListResponse>('GET', '/episodes')
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(e));
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const refresh = useThrottled(load, 400);
  useEventStream('/events', data?.lastEventId ?? null, refresh);

  const [shelf, setShelf] = useState<LibraryApiItem[] | null>(null);
  useEffect(() => {
    void fetchLibrary().then((items) => setShelf(libraryShelf(items)));
  }, []);

  // In the works: the episode holding the slot, then the ones waiting for it (owner requirement 2026-12-12: no queue).
  const queued = (data?.queue ?? []).map((id) => data!.episodes.find((e) => e.id === id)!).filter(Boolean);
  const current = data?.episodes.find(slotOf);
  const works = current ? [current, ...queued.filter((e) => e !== current)] : queued;
  const library = (data?.episodes ?? []).filter((e) => !works.includes(e));
  const libEmpty = libraryEmptyKey(data !== null && shelf !== null, (shelf?.length ?? 0) + library.length);

  return (
    <>
      <TplHero>{t('lobby.title')}</TplHero>
      <main id="main" tabIndex={-1} className="tpl-main lobby">
        <div className="lobby-actions">
          <Link to="/new" className="btn">
            {t('lobby.new')}
          </Link>
        </div>
        <ErrorText>{error ? errorText(t, error) : null}</ErrorText>
        {data?.runnerPaused ? (
          <p className="card card-accent mt-4 p-3" role="status">
            <strong className="tone-warn">{t('lobby.pausedGlobal')}</strong>
          </p>
        ) : null}

        <section aria-labelledby="now-title" className="lobby-section">
          <h2 id="now-title">{t('lobby.now')}</h2>
          <div aria-live="polite">
            {works.length > 0 ? (
              <ul className="tiles">
                {works.map((e) => (
                  <EpisodeCard key={e.id} e={e} />
                ))}
              </ul>
            ) : data ? (
              <p className="lobby-empty">{t('lobby.nowEmpty')}</p>
            ) : !error ? (
              <p className="muted">{t('common.loading')}</p>
            ) : null}
          </div>
        </section>

        <section aria-labelledby="lib-title" className="lobby-section">
          <h2 id="lib-title">{t('lobby.library')}</h2>
          {shelf !== null && shelf.length + library.length > 0 ? (
            <ul className="tiles">
              {shelf.map((i) => (
                <LibraryCard key={`l:${i.slug}`} i={i} />
              ))}
              {library.map((e) => (
                <EpisodeCard key={e.id} e={e} />
              ))}
            </ul>
          ) : libEmpty ? (
            <p className="lobby-empty">{t(libEmpty)}</p>
          ) : null}
        </section>
      </main>
      <Footer stock />
    </>
  );
}
