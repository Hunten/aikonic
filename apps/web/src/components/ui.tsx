import { isOpenSite } from '../lib/openSite';
import { forwardRef, Fragment, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type ComponentProps } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api } from '../lib/api';
import { LANGS, useSetLang, useT, type Lang } from '../lib/i18n';
import type { Tone } from '../lib/labels';
import { useLoaderActive } from './Loader';
import { NavLogo } from './Logo';

/* ---------- Button ---------- */

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'ghost' | 'danger';
  busy?: boolean;
  wide?: boolean;
};

/** Primary = template red. Busy disables the button and shows a spinner (hidden with reduced motion). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', busy = false, wide = false, className = '', disabled, children, type = 'button', ...rest },
  ref,
) {
  const cls = ['btn', variant === 'ghost' ? 'btn-ghost' : variant === 'danger' ? 'btn-danger' : '', wide ? 'btn-wide' : '', className]
    .filter(Boolean)
    .join(' ');
  return (
    <button ref={ref} type={type} className={cls} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy ? <span className="spin" aria-hidden="true" /> : null}
      {children}
    </button>
  );
});

/* ---------- Fields ---------- */

type FieldBase = { label: ReactNode; help?: ReactNode; error?: ReactNode; className?: string };

export const Field = forwardRef<HTMLInputElement, FieldBase & InputHTMLAttributes<HTMLInputElement>>(function Field(
  { label, help, error, className = '', id, ...rest },
  ref,
) {
  const auto = useId();
  const fid = id ?? auto;
  const describedBy = [help ? `${fid}-help` : '', error ? `${fid}-err` : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className={className}>
      <label htmlFor={fid} className="label">
        {label}
      </label>
      <input ref={ref} id={fid} className="field" aria-describedby={describedBy} aria-invalid={error ? true : undefined} {...rest} />
      {help ? (
        <p id={`${fid}-help`} className="help">
          {help}
        </p>
      ) : null}
      <div aria-live="assertive">{error ? <ErrorText id={`${fid}-err`}>{error}</ErrorText> : null}</div>
    </div>
  );
});

export function TextArea({ label, help, error, className = '', id, ...rest }: FieldBase & ComponentProps<'textarea'>) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className={className}>
      <label htmlFor={fid} className="label">
        {label}
      </label>
      <textarea id={fid} className="field" aria-describedby={help ? `${fid}-help` : undefined} {...rest} />
      {help ? (
        <p id={`${fid}-help`} className="help">
          {help}
        </p>
      ) : null}
      {error ? <ErrorText>{error}</ErrorText> : null}
    </div>
  );
}

export function Select({
  label,
  options,
  className = '',
  id,
  ...rest
}: { label: ReactNode; options: { value: string; label: string }[]; className?: string } & SelectHTMLAttributes<HTMLSelectElement>) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className={className}>
      <label htmlFor={fid} className="label">
        {label}
      </label>
      <select id={fid} className="field" {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Checkbox({ label, id, ...rest }: { label: ReactNode } & InputHTMLAttributes<HTMLInputElement>) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className="check">
      <input id={fid} type="checkbox" {...rest} />
      <label htmlFor={fid}>{label}</label>
    </div>
  );
}

/** Radio group drawn as cards (native radios: arrow keys, one tab stop). */
export function RadioCards({
  legend,
  name,
  options,
  value,
  onChange,
}: {
  legend: string;
  name: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <fieldset className="mt-5">
      <legend className="label">{legend}</legend>
      <div className="mt-1 grid gap-2 sm:grid-cols-2">
        {options.map((o) => (
          <label key={o.value} className="radio-card" data-checked={value === o.value}>
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Toggle chip: state is exposed with aria-pressed, never by colour alone (text stays). */
export function Chip({ pressed, onToggle, children }: { pressed: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" className="chip" aria-pressed={pressed} onClick={onToggle}>
      {children}
    </button>
  );
}

/* ---------- Card, Badge, ErrorText ---------- */

export function Card({ children, className = '', accent = false, as: As = 'div', ...rest }: { children: ReactNode; className?: string; accent?: boolean; as?: 'div' | 'section' | 'li' | 'article' } & Record<string, unknown>) {
  return (
    <As className={`card ${accent ? 'card-accent' : ''} ${className}`} {...rest}>
      {children}
    </As>
  );
}

const TONE_MARK: Record<Tone, string> = { ok: '✓', warn: '!', bad: '✕', active: '●', neutral: '○' };

/** Status badge: text + symbol; colour is only a third cue. */
export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`badge tone-${tone}`}>
      <span aria-hidden="true">{TONE_MARK[tone]}</span>
      <span className="badge-text">{children}</span>
    </span>
  );
}

export function ErrorText({ children, id }: { children: ReactNode; id?: string }) {
  if (!children) return null;
  return (
    <p role="alert" id={id} className="err">
      {children}
    </p>
  );
}

/* ---------- Table ---------- */

/** Table with a caption, `th scope` from the caller, and its own focusable horizontal scroller on narrow screens. */
export function Table({ caption, captionHidden = false, children }: { caption: string; captionHidden?: boolean; children: ReactNode }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="table">
        <caption className={captionHidden ? 'sr-only-focusable' : 'h3 pb-2'}>{caption}</caption>
        {children}
      </table>
    </div>
  );
}

/* ---------- Dialog (native) ---------- */

/** Native <dialog> confirm: focus moves into it, Escape closes, focus returns to the opener. */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dlg" aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId} className="h2">
        {title}
      </h2>
      <p className="mt-3">{body}</p>
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        <Button variant="ghost" onClick={onClose} autoFocus>
          {cancelLabel}
        </Button>
        <Button
          variant="danger"
          onClick={() => {
            onConfirm();
            onClose();
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </dialog>
  );
}

/* ---------- Nav, Footer, Layout ---------- */

/**
 * Small "RO | EN" language switch (DECISIONS "ierarhia butoanelor", item 3): two text buttons, the active one bold and
 * underlined (`aria-pressed`). The visible code stays in the accessible name; the autonym follows for screen readers.
 */
export function LangToggle() {
  const t = useT();
  const setLang = useSetLang();
  const order: Lang[] = ['ro', 'en'];
  return (
    <div className="lang-toggle" role="group" aria-label={t('nav.language')}>
      {order.map((id, i) => {
        const l = LANGS.find((x) => x.id === id)!;
        return (
          <Fragment key={id}>
            {i > 0 ? (
              <span className="lang-sep" aria-hidden="true">
                |
              </span>
            ) : null}
            <button type="button" className="lang-btn" aria-pressed={t.lang === id} lang={id} onClick={() => setLang(id)}>
              {id.toUpperCase()}
              <span className="sr-only"> {l.label}</span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

export function useSignOut(): () => Promise<void> {
  const navigate = useNavigate();
  return async () => {
    await api('POST', '/auth/logout').catch(() => {});
    navigate('/login');
  };
}

const CHEVRON = 'M9 6l6 6-6 6';
const SIGN_OUT_ICON = 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10';

/**
 * Nav (redesign from DECISIONS "ierarhia butoanelor din navbar / meniul burger"): logo left; then
 *   1. navigation as plain text rows/links (Home, My episodes, Monetising) with the current page marked (`aria-current`:
 *      red bar + bold in the panel, red underline inline); in the panel each row is >= 44 px with a chevron;
 *   2. ONE red primary action, "New film" -> the wizard (red is reserved for it);
 *   3. a small "RO | EN" toggle and 4. a small ghost "Sign out" in the panel's bottom row.
 * `variant="home"` is the template's absolute nav over the hero; `minimal` (login, admin, privacy) shows only the
 * language toggle.
 *
 * Burger (PLAN-WATCH W7): one DOM copy of the controls (`.top-right`). Above 900 px it is the inline row and the
 * button is hidden; at <= 900 px it is a panel under the button. A disclosure, not a modal: focus stays on the button,
 * the panel follows it in DOM order, no focus trap. Closes on Esc (focus back to the button), a link click or route
 * change, an outside click, focus leaving the nav, and when the viewport widens.
 */
export function Nav({ variant = 'app' }: { variant?: 'home' | 'app' | 'minimal' }) {
  const t = useT();
  const signOut = useSignOut();
  const loaderActive = useLoaderActive();
  const [open, setOpen] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const burger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { pathname } = useLocation();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    const mq = window.matchMedia?.('(min-width: 901px)');
    if (!mq) return;
    const onChange = () => {
      if (mq.matches) setOpen(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!nav.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
  const full = variant !== 'minimal';
  const rows: { to: string; label: string; end?: boolean }[] = [
    { to: '/', label: t('nav.home'), end: true },
    { to: '/lobby', label: t('nav.myEpisodes') },
    { to: '/monetising', label: t('nav.monetising') },
  ];
  return (
    <nav
      ref={nav}
      className={`top top-${variant}`}
      aria-label={t('nav.main')}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          setOpen(false);
          burger.current?.focus();
        }
      }}
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (open && to && !e.currentTarget.contains(to)) setOpen(false);
      }}
    >
      {variant === 'minimal' ? (
        <span aria-label="AIKONIC" role="img">
          <NavLogo loop={!loaderActive} />
        </span>
      ) : (
        <NavLink to="/" aria-label={t('nav.homeLink')} className="logo-link">
          <NavLogo loop={!loaderActive} />
        </NavLink>
      )}
      {full ? (
      <button
        ref={burger}
        type="button"
        className="burger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? t('nav.menuClose') : t('nav.menu')}
        onClick={() => setOpen((v) => !v)}
      >
        <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
          <path d={open ? 'M6 6l12 12M18 6L6 18' : 'M3 6h18M3 12h18M3 18h18'} />
        </svg>
      </button>
      ) : null}
      <div
        id={panelId}
        className={`top-right${full ? '' : ' top-right-min'}`}
        data-open={open || undefined}
        onClick={(e) => {
          if ((e.target as Element).closest('a')) setOpen(false);
        }}
      >
        {full ? (
          <>
            <ul className="nav-rows">
              {rows.map((r) => (
                <li key={r.to}>
                  <NavLink to={r.to} end={r.end} className="nav-row">
                    <span>{r.label}</span>
                    <svg className="chev" viewBox="0 0 24 24" aria-hidden="true">
                      <path d={CHEVRON} />
                    </svg>
                  </NavLink>
                </li>
              ))}
            </ul>
            <NavLink to="/new" className="btn nav-primary">
              {t('nav.newFilm')}
            </NavLink>
          </>
        ) : null}
        <div className="nav-foot">
          <LangToggle />
          {full && !isOpenSite() ? (
            <button type="button" className="nav-signout" onClick={() => void signOut()}>
              <svg className="ic-sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d={SIGN_OUT_ICON} />
              </svg>
              {t('nav.signOut')}
            </button>
          ) : null}
        </div>
      </div>
    </nav>
  );
}

/**
 * The one site footer, on every page (owner request 2026-12-12): the copyright line and the owner's notice (same
 * English wording in both UI languages), then the credits a page must keep (stock photos, CC BY attributions,
 * AI concept art). In normal flow after the page content, so it never covers the player or the menu.
 */
export function Footer({ stock = false, concepts = false, credits }: { stock?: boolean; concepts?: boolean; credits?: string }) {
  const t = useT();
  const extra = [credits, stock ? t('footer.stock') : null, concepts ? t('footer.concepts') : null].filter(Boolean).join(' ');
  return (
    <footer className="foot site-foot">
      <p className="foot-copy">{t('footer.copyright')}</p>
      <p className="foot-legal">{t('footer.legal')}</p>
      {extra ? <p className="foot-credits">{extra}</p> : null}
    </footer>
  );
}

export function SkipLink() {
  const t = useT();
  return (
    <a href="#main" className="sr-only-focusable skip btn">
      {t('nav.skip')}
    </a>
  );
}

/* ---------- Template page parts (monetising-4.html): banner hero, flip card ---------- */

/** The template's banner hero: a photo strip with the page title at its foot. */
export function TplHero({ children }: { children: ReactNode }) {
  return (
    <header className="tpl-hero">
      <h1>{children}</h1>
    </header>
  );
}

/**
 * The template's flip card. The back shows on hover (pointer devices only), on keyboard focus (the card itself when
 * `focusable`, or any control inside it) and on a tap (touch/pen toggles; a mouse click does not, so hover and
 * click never fight). The focus ring sits on the card, which does not rotate. Both faces stay in the DOM for screen
 * readers; the back repeats the title visually only (`aria-hidden`).
 */
export function FlipCard({
  front,
  back,
  focusable = false,
  className = '',
  style,
  label,
}: {
  front: ReactNode;
  back: ReactNode;
  focusable?: boolean;
  className?: string;
  style?: CSSProperties;
  label?: string;
}) {
  const [on, setOn] = useState(false);
  const pointer = useRef('mouse');
  return (
    <li
      className={`flip ${className}`}
      data-flipped={on || undefined}
      tabIndex={focusable ? 0 : undefined}
      aria-label={label}
      style={style}
      onPointerDown={(e) => {
        pointer.current = e.pointerType;
      }}
      onClick={(e) => {
        if (pointer.current === 'mouse') return;
        if ((e.target as Element).closest('a, button')) return; // the control acts, the card stays as it is
        setOn((v) => !v);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOn(false);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOn(false);
      }}
    >
      <div className="fl">
        <div className="f">{front}</div>
        <div className="k">{back}</div>
      </div>
    </li>
  );
}

/** Layout of the app pages (everything but Home and Login). */
export function Layout() {
  return (
    <div className="flex min-h-screen flex-col">
      <SkipLink />
      <Nav />
      <main id="main" tabIndex={-1} className="page w-full flex-1">
        <Outlet />
      </main>
      <Footer />
    </div>
  );
}

/**
 * Layout of the template pages (Monetising, My episodes): full-bleed banner hero, so no `.page` padding around the
 * page. The page renders its hero, `<main id="main" className="tpl-main">` and its footer (both carry the stock
 * photo credit).
 */
export function TplLayout() {
  return (
    <div className="tpl flex min-h-screen flex-col">
      <SkipLink />
      <Nav />
      <div className="flex w-full flex-1 flex-col">
        <Outlet />
      </div>
    </div>
  );
}

/** Layout of the watch pages (PLAN-WATCH): nav, then the page (player full width up to 1240 px) and its footer. */
export function WatchLayout() {
  return (
    <div className="flex min-h-screen flex-col">
      <SkipLink />
      <Nav />
      <Outlet />
    </div>
  );
}
