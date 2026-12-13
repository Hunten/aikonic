import { lazy, StrictMode, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import { LoaderProvider } from './components/Loader';
import { Footer, Layout, Nav, SkipLink, TplLayout, WatchLayout } from './components/ui';
import { api, setUnauthorizedHandler } from './lib/api';
import { loginState } from './lib/deepLink';
import { I18nProvider, useT } from './lib/i18n';
import { HomePage } from './pages/Home';
import { LobbyPage } from './pages/Lobby';
import { setOpenSite } from './lib/openSite';
import { LoginPage } from './pages/Login';
import { PrivacyPage } from './pages/Privacy';
import { WatchPage } from './pages/Watch';
import { WizardPage } from './pages/Wizard';
import './styles.css';

/**
 * The admin page is known only to the owner (owner decision 2026-12-12): no link to it anywhere, reached only by
 * typing /admin, independent of the site login (its own password screen; no /login redirect), and lazy-loaded so its
 * code is a separate chunk that normal visitors never download.
 */
/** The Monetising concept page and its long EN/RO texts are a separate chunk (keeps the main bundle small). */
const MonetisingPage = lazy(() =>
  import('./pages/Monetising').then(
    (m) => {
      sessionStorage.removeItem('chunk-reload');
      return { default: m.MonetisingPage };
    },
    (e: unknown) => chunkFailed(e),
  ),
);

/**
 * The Monetising chunk is served to a site session only (REVIEW-PAGES item 2). If it fails to load (session ended,
 * or a rebuild replaced it), check the session: signed out -> /login; still signed in -> reload once (new build).
 */
function chunkFailed(e: unknown): Promise<never> {
  const key = 'chunk-reload';
  return api('GET', '/auth/me').then(
    () => {
      if (sessionStorage.getItem(key)) {
        sessionStorage.removeItem(key);
        throw e;
      }
      sessionStorage.setItem(key, '1');
      window.location.reload();
      return new Promise<never>(() => {});
    },
    () => {
      window.location.assign('/login');
      return new Promise<never>(() => {});
    },
  );
}

const AdminPage = lazy(() => import('./pages/Admin').then((m) => ({ default: m.AdminPage })));

/**
 * The production page (screenplay, shots, steps, estimate, controls) is admin-only (owner requirement 2026-12-12,
 * item 4): its own lazy chunk, opened only with the admin session; anyone else goes to the home page. Its data comes
 * from the admin API (the admin cookie is scoped to /api/admin), so it needs no site session either.
 */
const EpisodePage = lazy(() => import('./pages/Episode').then((m) => ({ default: m.EpisodePage })));

function RequireAdmin() {
  const t = useT();
  const [state, setState] = useState<'checking' | 'ok' | 'no'>('checking');
  useEffect(() => {
    api('GET', '/admin/auth/me')
      .then(() => setState('ok'))
      .catch(() => setState('no'));
  }, []);
  if (state === 'checking') return <p className="p-8 muted">{t('common.checkingSession')}</p>;
  if (state === 'no') return <Navigate to="/" replace />;
  return (
    <Suspense fallback={<p className="p-8 muted">{t('common.loading')}</p>}>
      <Outlet />
    </Suspense>
  );
}

function AdminRoute() {
  const t = useT();
  return (
    <div className="flex min-h-screen flex-col">
      <SkipLink />
      <Nav variant="minimal" />
      <main id="main" tabIndex={-1} className="page w-full flex-1">
        <Suspense fallback={<p className="muted">{t('common.loading')}</p>}>
          <AdminPage />
        </Suspense>
      </main>
      <Footer />
    </div>
  );
}

/** Checks the session once (the intro loader, if any, plays over this); unauthenticated users go to /login. */
function RequireAuth() {
  const t = useT();
  const [state, setState] = useState<'checking' | 'ok' | 'no'>('checking');
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    // Keep the page the visitor wanted (a shared watch link): after the login they go straight there. Without this
    // state the 401 of the first /auth/me sent a cold deep link to /login with no way back.
    // A second 401 (StrictMode runs this effect twice; other calls in flight) arrives when we are already on /login:
    // it must not overwrite the saved page with "/".
    setUnauthorizedHandler(() => {
      if (window.location.pathname === '/login') return;
      navigate('/login', { replace: true, state: loginState(window.location.pathname, window.location.search) });
    });
    api<{ open?: boolean }>('GET', '/auth/me')
      .then((r) => {
        setOpenSite(Boolean(r.open));
        setState('ok');
      })
      .catch(() => setState('no'));
  }, [navigate]);
  if (state === 'checking') return <p className="p-8 muted">{t('common.checkingSession')}</p>;
  if (state === 'no') return <Navigate to="/login" replace state={loginState(location.pathname, location.search)} />;
  return <Outlet />;
}

function App() {
  return (
    <BrowserRouter>
      <I18nProvider>
        <LoaderProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            {/* Public: no session, no API call (privacy notice linked under the login form). */}
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/admin" element={<AdminRoute />} />
            <Route element={<RequireAdmin />}>
              <Route element={<Layout />}>
                <Route path="episodes/:id" element={<EpisodePage />} />
              </Route>
            </Route>
            <Route element={<RequireAuth />}>
              <Route index element={<HomePage />} />
              <Route element={<TplLayout />}>
                <Route path="lobby" element={<LobbyPage />} />
                <Route
                  path="monetising"
                  element={
                    <Suspense fallback={null}>
                      <MonetisingPage />
                    </Suspense>
                  }
                />
              </Route>
              <Route element={<WatchLayout />}>
                <Route path="watch/e/:episodeId" element={<WatchPage kind="episode" />} />
                <Route path="watch/l/:slug" element={<WatchPage kind="library" />} />
              </Route>
              <Route element={<Layout />}>
                <Route path="new" element={<WizardPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Route>
          </Routes>
        </LoaderProvider>
      </I18nProvider>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
