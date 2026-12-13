import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Button, Field, Footer, Nav } from '../components/ui';
import { api } from '../lib/api';
import { safeFrom } from '../lib/deepLink';
import { errorText } from '../lib/errors';
import { useT, useTitle } from '../lib/i18n';

export function LoginPage() {
  const t = useT();
  useTitle(t('login.title'));
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Focused at once, under the loader: typing during the intro already fills the field.
    input.current?.focus();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/auth/login', { password });
      navigate(safeFrom((location.state as { from?: unknown } | null)?.from), { replace: true });
    } catch (err) {
      setError(errorText(t, err));
      setPassword('');
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <Nav variant="minimal" />
      <main id="main" className="grid flex-1 place-items-center px-4 pb-16">
        <form onSubmit={submit} className="card w-full max-w-sm p-6" aria-labelledby="login-title">
          <h1 id="login-title" className="h1" style={{ fontSize: 34 }}>
            {t('login.heading')}
          </h1>
          <p className="mt-2 muted">{t('login.sub')}</p>
          <Field
            ref={input}
            className="mt-6"
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            label={t('login.password')}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={error}
          />
          <Button type="submit" className="mt-6" wide busy={busy} disabled={password.length === 0}>
            {busy ? t('login.checking') : t('login.submit')}
          </Button>
          <p className="mt-4 text-sm muted">
            {t('login.notice')}{' '}
            <Link to="/privacy" className="text-link">
              {t('login.privacyLink')}
            </Link>
          </p>
        </form>
      </main>
      <Footer />
    </div>
  );
}
