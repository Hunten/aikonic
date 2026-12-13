import { useEffect, useId, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { api, type EpisodeListItem } from '../lib/api';
import { useT } from '../lib/i18n';
import { fetchLibrary, moreToWatch, type Current, type LibraryApiItem, type Row } from '../lib/library';
import { glowX } from '../pages/Lobby';

/**
 * "More to watch" (PLAN-WATCH W6): one row of 2:3 cards with scroll-snap, as the template's `.row.movies`. Playable
 * cards (the trailer, the viewer's own playable episodes) are links with the title as link text and a tag; concept
 * cards are plain list items with a "Coming soon" chip: not links, not buttons, not focusable.
 */
export function MoreToWatch({ current = null, library, episodes }: { current?: Current; library?: LibraryApiItem[] | null; episodes?: EpisodeListItem[] | null }) {
  const t = useT();
  const titleId = useId();
  const [lib, setLib] = useState<LibraryApiItem[] | null>(library ?? null);
  const [own, setOwn] = useState<EpisodeListItem[] | null>(episodes ?? null);
  useEffect(() => {
    if (library === undefined) void fetchLibrary().then(setLib);
    else setLib(library);
  }, [library]);
  useEffect(() => {
    if (episodes === undefined) {
      api<{ episodes: EpisodeListItem[] }>('GET', '/episodes')
        .then((r) => setOwn(r.episodes))
        .catch(() => setOwn([]));
    } else setOwn(episodes);
  }, [episodes]);
  const rows = moreToWatch({ library: lib ?? [], episodes: own ?? [], current, lang: t.lang });
  return (
    <section className="more" aria-labelledby={titleId}>
      <h2 id={titleId}>{t('more.title')}</h2>
      {/* Rendered once both lists are in, so cards are never inserted in front of what is already shown. */}
      {lib !== null && own !== null ? (
        <ul className="row">
          {rows.map((r) => (r.kind === 'concept' ? <ConceptCard key={r.key} r={r} /> : <PlayableCard key={r.key} r={r} />))}
        </ul>
      ) : (
        <p className="muted">{t('common.loading')}</p>
      )}
      <p className="more-note">{t('more.conceptNote')}</p>
    </section>
  );
}

function Thumb({ image, glowKey }: { image: string | null; glowKey: string }) {
  return (
    <span className="th" style={{ '--x': glowX(glowKey) } as CSSProperties}>
      {image ? <img src={image} alt="" width={400} height={596} loading="lazy" decoding="async" /> : null}
    </span>
  );
}

function PlayableCard({ r }: { r: Exclude<Row, { kind: 'concept' }> }) {
  const t = useT();
  const tag = r.kind === 'library' ? t('more.trailer') : t('more.own');
  return (
    <li className="mcard" data-current={r.current || undefined}>
      <Link to={r.href} aria-current={r.current ? 'page' : undefined}>
        <Thumb image={r.image} glowKey={r.key} />
        <span className="mcard-tags">
          <span className="mtag">{tag}</span>
          {r.current ? <span className="mtag mtag-now">{t('more.now')}</span> : null}
        </span>
        <span className="mcard-title">{r.title}</span>
      </Link>
    </li>
  );
}

function ConceptCard({ r }: { r: Extract<Row, { kind: 'concept' }> }) {
  const t = useT();
  return (
    <li className="mcard mcard-concept">
      <Thumb image={r.image} glowKey={r.key} />
      <span className="mcard-tags">
        <span className="mtag mtag-soon">{t('more.soon')}</span>
      </span>
      <span className="mcard-title">{t(r.titleKey)}</span>
      <span className="mcard-sub">{t(r.genreKey)}</span>
    </li>
  );
}
/* end ConceptCard */
