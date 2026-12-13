import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Badge, Button, Card, ConfirmDialog, ErrorText, Field, Table } from '../components/ui';
import { api, ApiError, type AppEvent, type EpisodeListItem, type HealthCheck } from '../lib/api';
import { episodeStatusLabel } from '../lib/labels';
import { errorText } from '../lib/errors';
import { useT, useTitle, type T } from '../lib/i18n';
import { adminEn, type AdminKey } from '../lib/i18n/admin.en';
import { adminRo } from '../lib/i18n/admin.ro';
import { format, type Params } from '../lib/i18n/core';
import type { MessageKey } from '../lib/i18n/en';
import type { Tone } from '../lib/labels';
import { useEventStream } from '../lib/sse';

type LaunchCounts = { launches: number; failed: number; submits: number; waits: number };
/** GET /api/admin/credits (Magnific credits and MCP launches); absent on an older server. */
type Credits = {
  today: number;
  dayCap: number;
  filmCap: number;
  perEpisode: { id: string; title: string | null; deleted: boolean; credits: number }[];
  launches: { today: LaunchCounts; total: LaunchCounts };
};
type Creations = { hour: number; day: number; sessionsLastHour: number; limits: { perSessionHour: number; perHour: number; perDay: number } };
type Health = { checks: HealthCheck[]; runnerPaused: boolean; checkedAt: string };
type Usage = {
  episode_id: string | null;
  title: string | null;
  calls: number;
  failed: number;
  input_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
};

const CHECK_TONE: Record<HealthCheck['status'], Tone> = { ok: 'ok', warn: 'warn', fail: 'bad', skipped: 'neutral' };

function describe(e: AppEvent): string {
  const p = e.payload;
  if (p.from !== undefined || p.to !== undefined) return `${String(p.from ?? '—')} → ${String(p.to)}${p.event ? ` (${String(p.event)})` : ''}`;
  return JSON.stringify(p);
}

/** Admin password form (the admin session is separate from the site session). */
type AdminT = Omit<T, never> & { (key: MessageKey | AdminKey, params?: Params): string };

const isAdminKey = (k: string): k is AdminKey => Object.hasOwn(adminEn, k);

/** The site translator plus the admin-only dictionaries (which live only in this lazy chunk). */
function useAdminT(): AdminT {
  const t = useT();
  return useMemo(() => {
    const dict: Record<AdminKey, string> = t.lang === 'ro' ? adminRo : adminEn;
    const at = ((key: string, params?: Params) =>
      isAdminKey(key) ? format(dict[key], params) : t(key as MessageKey, params)) as AdminT;
    at.dyn = (key, fallback, params) => (isAdminKey(key) ? format(dict[key], params) : t.dyn(key, fallback, params));
    at.lang = t.lang;
    at.locale = t.locale;
    return at;
  }, [t]);
}

function AdminLogin({ onDone }: { onDone: () => void }) {
  const t = useAdminT();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/admin/auth/login', { password });
      onDone();
    } catch (err) {
      setError(errorText(t, err));
      setPassword('');
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="card mx-auto mt-6 w-full max-w-sm p-6" aria-labelledby="admin-login-title">
      <h1 id="admin-login-title" className="h1" style={{ fontSize: 34 }}>
        {t('admin.loginTitle')}
      </h1>
      <p className="mt-2 muted">{t('admin.loginSub')}</p>
      <Field
        ref={input}
        className="mt-6"
        id="admin-password"
        type="password"
        autoComplete="current-password"
        required
        label={t('admin.password')}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={error}
      />
      <Button type="submit" className="mt-6" wide busy={busy} disabled={password.length === 0}>
        {busy ? t('login.checking') : t('admin.enter')}
      </Button>
    </form>
  );
}

type SurpriseAdmin = { enabled: boolean; used: { day: number }; limits: { perSession: number; perDay: number } };

function AdminPanel({ onExit }: { onExit: () => void }) {
  const t = useAdminT();
  const [health, setHealth] = useState<Health | null>(null);
  const [checking, setChecking] = useState(false);
  const [log, setLog] = useState<AppEvent[]>([]);
  const [lastId, setLastId] = useState<number | null>(null);
  const [usage, setUsage] = useState<Usage[]>([]);
  const [error, setError] = useState('');
  const [creations, setCreations] = useState<Creations | null>(null);
  const [credits, setCredits] = useState<Credits | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [allDone, setAllDone] = useState(false);
  const [surprise, setSurprise] = useState<SurpriseAdmin | null>(null);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === 'admin_required') onExit();
      else setError(errorText(t, e));
    },
    [onExit, t],
  );

  const check = useCallback(() => {
    setChecking(true);
    api<Health>('GET', '/admin/health')
      .then((h) => setHealth(h))
      .catch(fail)
      .finally(() => setChecking(false));
  }, [fail]);

  useEffect(() => {
    check();
    api<{ events: AppEvent[] }>('GET', '/admin/log')
      .then((r) => {
        setLog(r.events.slice(-100));
        setLastId(r.events.length > 0 ? r.events[r.events.length - 1]!.id : 0);
      })
      .catch(fail);
    api<{ usage: Usage[] }>('GET', '/admin/usage')
      .then((r) => setUsage(r.usage))
      .catch(() => {});
    api<Creations>('GET', '/admin/creations')
      .then(setCreations)
      .catch(() => {});
    api<Credits>('GET', '/admin/credits')
      .then(setCredits)
      .catch(() => {});
    api<SurpriseAdmin>('GET', '/admin/surprise')
      .then(setSurprise)
      .catch(() => {});
  }, [check, fail]);

  /** Kill switch of "Surprise me" (stored in the database: takes effect at once, no restart). */
  async function toggleSurprise() {
    if (!surprise) return;
    setError('');
    try {
      const r = await api<{ enabled: boolean }>('POST', '/admin/surprise', { enabled: !surprise.enabled });
      setSurprise({ ...surprise, enabled: r.enabled });
    } catch (e) {
      fail(e);
    }
  }

  // Admin stream: carries everything, including `log` and `health.changed`.
  useEventStream('/admin/events', lastId, (e) => {
    setLog((l) => [...l.slice(-99), e]);
    if (e.type === 'runner.state') setHealth((h) => (h ? { ...h, runnerPaused: Boolean(e.payload.paused) } : h));
  });

  async function toggleRunner() {
    setError('');
    try {
      const r = await api<{ runnerPaused: boolean }>('POST', health?.runnerPaused ? '/admin/runner/resume' : '/admin/runner/pause');
      setHealth((h) => (h ? { ...h, runnerPaused: r.runnerPaused } : h));
    } catch (e) {
      fail(e);
    }
  }

  async function signOutAll() {
    setError('');
    setAllDone(false);
    try {
      await api('POST', '/admin/sessions/revoke-all');
      setAllDone(true);
    } catch (e) {
      fail(e);
    }
  }

  async function exit() {
    await api('POST', '/admin/auth/logout').catch(() => {});
    onExit();
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="h1">{t('admin.title')}</h1>
        <Button variant="ghost" onClick={() => void exit()}>
          {t('admin.exit')}
        </Button>
      </div>
      <ErrorText>{error}</ErrorText>

      <Card as="section" aria-labelledby="runner-title" className="mt-6 p-5">
        <h2 id="runner-title" className="h2">
          {t('admin.generation')}
        </h2>
        <p className="mt-2" aria-live="polite">
          {health ? (health.runnerPaused ? t('admin.runnerPaused') : t('admin.runnerRunning')) : '…'}
        </p>
        <Button className="mt-3" onClick={() => void toggleRunner()} disabled={!health}>
          {health?.runnerPaused ? t('admin.resumeAll') : t('admin.pauseAll')}
        </Button>
      </Card>

      {surprise ? (
        <Card as="section" aria-labelledby="surprise-title" className="mt-6 p-5">
          <h2 id="surprise-title" className="h2">
            {t('admin.surprise')}
          </h2>
          <p className="mt-2 text-sm muted">{t('admin.surpriseSub')}</p>
          <p className="mt-2" aria-live="polite">
            {surprise.enabled ? t('admin.surpriseOn') : t('admin.surpriseOff')}
          </p>
          <p className="mt-1 text-sm muted">{t('admin.surpriseUsed', { n: surprise.used.day, max: surprise.limits.perDay, per: surprise.limits.perSession })}</p>
          <Button className="mt-3" variant={surprise.enabled ? 'ghost' : 'primary'} onClick={() => void toggleSurprise()}>
            {surprise.enabled ? t('admin.surpriseTurnOff') : t('admin.surpriseTurnOn')}
          </Button>
        </Card>
      ) : null}

      <Card as="section" aria-labelledby="credits-title" className="mt-6 p-5">
        <h2 id="credits-title" className="h2">
          {t('admin.credits')}
        </h2>
        <p className="mt-2 text-sm muted">{t('admin.creditsSub')}</p>
        {credits ? (
          <>
            <ul className="mt-3 grid gap-1">
              <li>{t('admin.creditsToday', { n: credits.today, max: credits.dayCap })}</li>
              <li>{t('admin.creditsFilmCap', { max: credits.filmCap })}</li>
              <li>
                {t('admin.launchesToday', {
                  n: credits.launches.today.launches,
                  submits: credits.launches.today.submits,
                  waits: credits.launches.today.waits,
                  failed: credits.launches.today.failed,
                })}
              </li>
              <li>{t('admin.launchesTotal', { n: credits.launches.total.launches, failed: credits.launches.total.failed })}</li>
            </ul>
            {credits.perEpisode.length > 0 ? (
              <ul className="mt-3 grid gap-1 text-sm">
                {credits.perEpisode.map((e) => (
                  <li key={e.id}>
                    {t('admin.creditsEpisode', { title: e.title ?? (e.deleted ? t('admin.deletedEpisode') : e.id.slice(0, 8)), n: e.credits })}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm muted">{t('admin.creditsNone')}</p>
            )}
          </>
        ) : (
          <p className="mt-3 muted">…</p>
        )}
      </Card>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        <Card as="section" aria-labelledby="creations-title" className="p-5">
          <h2 id="creations-title" className="h2">
            {t('admin.creations')}
          </h2>
          <p className="mt-2 text-sm muted">{t('admin.creationsSub')}</p>
          {creations ? (
            <ul className="mt-3 grid gap-1">
              <li>{t('admin.creationsHour', { n: creations.hour, max: creations.limits.perHour })}</li>
              <li>{t('admin.creationsDay', { n: creations.day, max: creations.limits.perDay })}</li>
              <li>{t('admin.creationsSessions', { n: creations.sessionsLastHour, max: creations.limits.perSessionHour })}</li>
            </ul>
          ) : (
            <p className="mt-3 muted">…</p>
          )}
        </Card>
        <Card as="section" aria-labelledby="sessions-title" className="p-5">
          <h2 id="sessions-title" className="h2">
            {t('admin.sessions')}
          </h2>
          <p className="mt-2 text-sm muted">{t('admin.sessionsSub')}</p>
          <Button variant="danger" className="mt-3" onClick={() => setConfirmAll(true)}>
            {t('admin.signOutAll')}
          </Button>
          <p className="mt-2 text-sm" role="status">
            {allDone ? t('admin.signOutAllDone') : ''}
          </p>
          <ConfirmDialog
            open={confirmAll}
            title={t('admin.signOutAllTitle')}
            body={t('admin.signOutAllBody')}
            confirmLabel={t('admin.signOutAll')}
            cancelLabel={t('admin.cancel')}
            onConfirm={() => void signOutAll()}
            onClose={() => setConfirmAll(false)}
          />
        </Card>
      </div>

      <section aria-labelledby="health-title" className="mt-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 id="health-title" className="h2">
            {t('admin.checks')}
          </h2>
          <Button variant="ghost" onClick={check} busy={checking}>
            {checking ? t('admin.checking') : t('admin.checkAgain')}
          </Button>
        </div>
        <Card className="mt-3 p-3">
          <Table caption={t('admin.checks')} captionHidden>
            <thead>
              <tr>
                <th scope="col">{t('admin.col.check')}</th>
                <th scope="col">{t('admin.col.status')}</th>
                <th scope="col">{t('admin.col.details')}</th>
              </tr>
            </thead>
            <tbody aria-live="polite">
              {(health?.checks ?? []).map((c) => (
                <tr key={c.id}>
                  <th scope="row" className="font-semibold">
                    {t.dyn(`check.${c.id}`, c.label)}
                  </th>
                  <td>
                    <Badge tone={CHECK_TONE[c.status]}>{t.dyn(`checkStatus.${c.status}`, c.status)}</Badge>
                  </td>
                  <td className="muted break-words">{c.detail}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
        {health ? <p className="mt-1 text-sm muted">{t('admin.lastCheck', { when: new Date(health.checkedAt).toLocaleString(t.locale) })}</p> : null}
      </section>

      <AdminEpisodes t={t} />

      <section aria-labelledby="usage-title" className="mt-8">
        <h2 id="usage-title" className="h2">
          {t('admin.usage')}
        </h2>
        {usage.length === 0 ? (
          <p className="mt-2 muted">{t('admin.usageEmpty')}</p>
        ) : (
          <Card className="mt-3 p-3">
            <Table caption={t('admin.usage')} captionHidden>
              <thead>
                <tr>
                  <th scope="col">{t('admin.col.episode')}</th>
                  <th scope="col">{t('admin.col.calls')}</th>
                  <th scope="col">{t('admin.col.input')}</th>
                  <th scope="col">{t('admin.col.cache')}</th>
                  <th scope="col">{t('admin.col.output')}</th>
                </tr>
              </thead>
              <tbody>
                {usage.map((u) => (
                  <tr key={u.episode_id ?? 'none'}>
                    <th scope="row" className="font-normal">
                      {u.title ?? u.episode_id ?? '—'}
                    </th>
                    <td>
                      {u.calls}
                      {u.failed ? ` ${t('admin.failedCalls', { n: u.failed })}` : ''}
                    </td>
                    <td>{u.input_tokens}</td>
                    <td>
                      {u.cache_write_tokens} / {u.cache_read_tokens}
                    </td>
                    <td>{u.output_tokens}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        )}
      </section>

      <section aria-labelledby="log-title" className="mt-8">
        <h2 id="log-title" className="h2">
          {t('admin.log')}
        </h2>
        <ol className="card mt-3 max-h-96 overflow-y-auto p-3 font-mono text-xs" tabIndex={0} aria-label={t('admin.logLabel')}>
          {log
            .slice()
            .reverse()
            .map((e) => (
              <li key={e.id} className="border-b border-line py-1 break-words">
                <span className="muted">
                  #{e.id} {new Date(e.createdAt).toLocaleTimeString(t.locale)}
                </span>{' '}
                {e.type} {describe(e)}
              </li>
            ))}
        </ol>
      </section>
    </div>
  );
}

/** Links to the admin-only production page of each episode (newest first). */
function AdminEpisodes({ t }: { t: AdminT }) {
  const [eps, setEps] = useState<EpisodeListItem[] | null>(null);
  useEffect(() => {
    api<{ episodes: EpisodeListItem[] }>('GET', '/admin/episodes')
      .then((r) => setEps([...r.episodes].sort((a, b) => b.createdAt.localeCompare(a.createdAt))))
      .catch(() => setEps([]));
  }, []);
  return (
    <section aria-labelledby="episodes-title" className="mt-8">
      <h2 id="episodes-title" className="h2">
        {t('admin.episodes')}
      </h2>
      <p className="mt-1 text-sm muted">{t('admin.episodesSub')}</p>
      {eps === null ? (
        <p className="mt-2 muted">{t('common.loading')}</p>
      ) : eps.length === 0 ? (
        <p className="mt-2 muted">{t('admin.episodesEmpty')}</p>
      ) : (
        <ul className="mt-3 grid gap-2">
          {eps.map((e) => (
            <li key={e.id}>
              <Link to={`/episodes/${e.id}`} className="nav-link" aria-label={t('admin.episodeOpen', { title: e.title ?? e.prompt.slice(0, 60) })}>
                {e.title ?? e.prompt.slice(0, 60)}
              </Link>{' '}
              <span className="text-sm muted">· {episodeStatusLabel(t, e.status)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AdminPage() {
  const t = useAdminT();
  useTitle(t('admin.title'));
  const [state, setState] = useState<'checking' | 'login' | 'in'>('checking');
  const [error, setError] = useState('');
  useEffect(() => {
    api('GET', '/admin/auth/me')
      .then(() => setState('in'))
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === 'admin_required') setState('login');
        else setError(errorText(t, e));
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorText>{error}</ErrorText>;
  if (state === 'checking') return <p className="muted">{t('common.loading')}</p>;
  if (state === 'login') return <AdminLogin onDone={() => setState('in')} />;
  return <AdminPanel onExit={() => setState('login')} />;
}
