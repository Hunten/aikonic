import { useCallback, useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { MoreToWatch } from '../components/MoreToWatch';
import { Footer, Nav, SkipLink } from '../components/ui';
import { SurpriseButton, SurpriseStatus } from '../components/Surprise';
import { useSurprise } from '../lib/surprise';
import { submitOnEnter, useAutoGrow } from '../lib/autogrow';
import { api, generationOpen, type CreateQuota, type EpisodeListItem } from '../lib/api';
import { createLimitText } from '../lib/errors';
import { wallLayout } from '../lib/home';
import { fetchLibrary, nowOnAikonic, type LibraryApiItem } from '../lib/library';
import { useT, useTitle } from '../lib/i18n';

type ListResponse = { episodes: EpisodeListItem[] };
/** The wizard's prompt limit (PROMPT_MAX on the server; the wizard reads it from /config). */
const IDEA_MAX = 600;
/** Past about one line of the field next to the buttons, the field takes the whole row and the buttons go under it. */
const IDEA_ONE_LINE = 40;

/**
 * Home = the owner's template (aikonic.html), in order: nav, hero with the 40-tile tilted wall, h1, sub line,
 * idea form; "Now on AIKONIC" with the real library films as 2:3 poster cards (never empty); footer with the photo credit.
 */
export function HomePage() {
  const t = useT();
  useTitle(null);
  const navigate = useNavigate();
  const [idea, setIdea] = useState('');
  const [all, setAll] = useState<EpisodeListItem[] | null>(null);
  const [lib, setLib] = useState<LibraryApiItem[] | null>(null);
  // The whole idea stays visible: a textarea that grows with the text (Enter submits, Shift+Enter = new line).
  const input = useAutoGrow(idea);
  const [limitError, setLimitError] = useState('');
  const [checking, setChecking] = useState(false);
  // "Surprise me": the idea goes into the field (editable), focus moves there; nothing is submitted.
  const putIdea = useCallback((text: string) => {
    setIdea(text);
    input.current?.focus();
  }, []);
  const surprise = useSurprise(t.lang, null, putIdea);

  useEffect(() => {
    api<ListResponse>('GET', '/episodes')
      .then((r) => setAll(r.episodes))
      .catch(() => setAll([]));
    void fetchLibrary().then(setLib);
  }, []);
  const now = lib !== null && all !== null ? nowOnAikonic({ library: lib, episodes: all, lang: t.lang }) : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = idea.trim();
    if (!text || checking) return;
    setLimitError('');
    // Creation limit (L1): say so here instead of after the wizard. Any error (older server, network) just goes on.
    setChecking(true);
    const quota = await api<CreateQuota>('GET', '/create-quota').catch(() => null);
    setChecking(false);
    // Emergency stop (GENERATION_ENABLED=false on the server): no standing notice, only this text after a submit.
    if (quota && !generationOpen(quota)) {
      setLimitError(t('error.generation_disabled'));
      return;
    }
    if (quota?.block) {
      setLimitError(createLimitText(t, quota.block.code, quota.block.limit, quota.block.retryAfterSec));
      return;
    }
    // The idea travels in router state, never in the URL.
    navigate('/new', { state: { idea: text } });
  }

  return (
    <div className="home">
      <SkipLink />
      <Nav variant="home" />
      <header className="hero">
        <div id="wall" aria-hidden="true">
          {wallLayout().map((tile) => (
            <div key={tile.i} className="t" style={{ '--x': tile.x } as CSSProperties}>
              <span>{t(tile.titleKey)}</span>
              <img src={tile.src} alt="" loading={tile.eager ? 'eager' : 'lazy'} decoding="async" onError={(e) => (e.currentTarget.hidden = true)} />
            </div>
          ))}
        </div>
        <main className="c" id="main" tabIndex={-1}>
          <h1>{t('home.title')}</h1>
          <p>{t('home.sub')}</p>
          <form className={`idea${idea.length > IDEA_ONE_LINE ? ' long' : ''}`} onSubmit={(e) => void submit(e)} aria-describedby={limitError ? 'idea-limit' : undefined}>
            <textarea
              ref={input}
              id="q"
              rows={1}
              maxLength={IDEA_MAX}
              onKeyDown={submitOnEnter}
              required
              aria-label={t('home.ideaLabel')}
              placeholder={t('home.ideaPlaceholder')}
              value={idea}
              onChange={(e) => setIdea(e.target.value)}
            />
            {surprise.shown ? <SurpriseButton busy={surprise.busy} onClick={surprise.run} /> : null}
            <button className="btn" type="submit">
              {t('home.makeIt')}
            </button>
          </form>
          <SurpriseStatus error={surprise.error} done={surprise.done} />
          <div id="s" aria-live="polite">
            {limitError ? (
              <p id="idea-limit" className="limit-note">
                {limitError}
              </p>
            ) : null}
          </div>
        </main>
      </header>
      <section className="last" aria-labelledby="last-title">
        <h2 id="last-title">{t(now?.soon ? 'home.soonTitle' : 'home.lastTitle')}</h2>
        <p className="sub">{t(now?.soon ? 'home.soonSub' : 'home.lastSub')}</p>
        {now ? (
          <ul className="three now">
            {now.cards.map((c) =>
              c.kind === 'concept' ? (
                <li key={c.key} className="po po-soon">
                  <img src={c.image} alt="" width={400} height={596} loading="lazy" decoding="async" />
                  <span className="cap">
                    <span className="mtag mtag-soon">{t('more.soon')}</span>
                    <strong>{t(c.titleKey)}</strong>
                    <small>{t(c.genreKey)}</small>
                  </span>
                </li>
              ) : (
                <li key={c.key}>
                  <Link to={c.href} className="po">
                    {c.image ? <img src={c.image} alt="" width={480} height={720} loading="lazy" decoding="async" /> : null}
                    <span className="cap">
                      <span className="mtag">{t(c.tag)}</span>
                      {/* A library poster already shows its title (the text stays for screen readers); a generated film's
                          card is a frame of the film, so its title stays visible. */}
                      <strong className={c.image && c.kind === 'library' ? 'sr-only' : undefined}>{c.title}</strong>
                    </span>
                  </Link>
                </li>
              ),
            )}
          </ul>
        ) : (
          <p className="muted">{t('common.loading')}</p>
        )}
      </section>
      <div className="home-more">
        <MoreToWatch episodes={all} library={lib} />
      </div>
      <Footer credits={t('home.footer')} concepts />
    </div>
  );
}
