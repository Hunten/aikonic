import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { Badge, Button, Card, Checkbox, ConfirmDialog, ErrorText, Table } from '../components/ui';
import { api, usd, type Episode, type EpisodeDetail, type EstimateResponse, type LlmTotals, type ShotView } from '../lib/api';
import { errorText } from '../lib/errors';
import { useT, useTitle } from '../lib/i18n';
import { chunkStatusLabel, episodeStatusLabel, episodeTone, kindLabel, shotStatusLabel, shotTone } from '../lib/labels';
import { useEventStream, useThrottled } from '../lib/sse';
import { blockingShot } from '../lib/player';
import type { Tone } from '../lib/labels';


type SpShot = {
  id: string;
  kind: string;
  durationSec: number;
  sceneLocation: string;
  characters: string[];
  startFramePrompt: string;
  endFramePrompt?: string;
  videoMotionPrompt: string;
  dialogue: { characterId: string; line: string; tone?: string }[];
  narration?: string;
  musicCue?: { mood: string; intensity: number };
  sfxCue?: string;
};
type Screenplay = {
  title: string;
  logline?: string;
  styleBible: { palette: string; lenses: string; lighting: string; rules: string[] };
  characters: { id: string; name: string; visualDescription: string }[];
  chunks: { idx: number; act: string; shots: SpShot[] }[];
};
type ScreenplayResponse = { screenplay: Screenplay; warnings?: string[]; skeletonId?: string };

/** Rule warnings arrive as codes (`dialogue_run`, `no_dialogue`, `unused_character:<name>`). */
function warningText(t: ReturnType<typeof useT>, w: string): string {
  const [code, name = ''] = w.split(/:(.*)/s);
  return t.dyn(`spwarn.${code}`, w, { name });
}

const HELPLINE_URL = 'https://findahelpline.com';

/** Claude usage of this episode (screenplay calls); shown only when Claude was used. */
function ClaudeUsage({ llm }: { llm?: LlmTotals | null }) {
  const t = useT();
  // Optional: an older server (before Phase 2) does not send it.
  if (!llm || llm.calls === 0) return null;
  return (
    <p className="mt-2 text-sm muted">
      {t('sp.claudeUsed', { calls: llm.calls, input: (llm.inputTokens + llm.cacheWriteTokens + llm.cacheReadTokens).toLocaleString(t.locale), output: llm.outputTokens.toLocaleString(t.locale) })}
    </p>
  );
}

/** Progress while the screenplay is written: one step per Claude call (bible, then one per chunk). */
function ScriptingProgress({ p }: { p: { done: number; total: number } }) {
  const t = useT();
  return (
    <Card as="section" aria-labelledby="sp-progress-title" className="mt-6 p-5">
      <h2 id="sp-progress-title" className="h2">
        {t('sp.writing')}
      </h2>
      <progress className="sp-progress mt-3" max={p.total} value={p.done} aria-labelledby="sp-progress-title" />
      <p className="mt-1 text-sm muted">{t('sp.progress', { done: p.done, total: p.total })}</p>
    </Card>
  );
}

/** Shown when Claude declined because the idea suggests the viewer may be in crisis (strings from ../aikonic). */
function CrisisBox() {
  const t = useT();
  return (
    <div className="card card-accent mt-4 p-4" role="note">
      <p className="font-semibold">{t('crisis.call')}</p>
      <p className="mt-2">
        {t('crisis.helplineBefore')}{' '}
        <a href={HELPLINE_URL} target="_blank" rel="noopener noreferrer" className="underline">
          {t('crisis.helplineLink')}
        </a>
        {t('crisis.helplineAfter')}
      </p>
    </div>
  );
}

function ShotItem({ s, sp }: { s: SpShot; sp: Screenplay }) {
  const t = useT();
  const name = (id: string) => sp.characters.find((c) => c.id === id)?.name ?? id;
  return (
    <li className="card p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone={s.kind === 'dialogue' ? 'active' : s.kind === 'narration' ? 'ok' : 'neutral'}>{kindLabel(t, s.kind)}</Badge>
        <span>{t('unit.sec', { n: s.durationSec })}</span>
        <span className="muted break-words">{s.sceneLocation}</span>
      </div>
      {s.dialogue.map((l, i) => (
        <p key={i} className="mt-2">
          <strong>{name(l.characterId)}:</strong> {t('quote', { text: l.line })}
          {l.tone ? <span className="muted"> ({l.tone})</span> : null}
        </p>
      ))}
      {s.narration ? <p className="mt-2 italic">{t('episode.narrator', { text: s.narration })}</p> : null}
      {s.characters.length > 0 && s.kind !== 'dialogue' ? (
        <p className="mt-1 text-sm muted">{t('sp.onScreen', { names: s.characters.map(name).join(', ') })}</p>
      ) : null}
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer">{t('sp.prompts')}</summary>
        <dl className="mt-2 grid gap-1">
          <dt className="muted">{t('sp.startFrame')}</dt>
          <dd className="break-words">{s.startFramePrompt}</dd>
          {s.endFramePrompt ? (
            <>
              <dt className="muted">{t('sp.endFrame')}</dt>
              <dd className="break-words">{s.endFramePrompt}</dd>
            </>
          ) : null}
          <dt className="muted">{t('sp.motion')}</dt>
          <dd className="break-words">{s.videoMotionPrompt}</dd>
          {s.musicCue ? (
            <>
              <dt className="muted">{t('sp.music')}</dt>
              <dd>{t('sp.musicLine', { mood: s.musicCue.mood, intensity: Math.round(s.musicCue.intensity * 100) })}</dd>
            </>
          ) : null}
          {s.sfxCue ? (
            <>
              <dt className="muted">{t('sp.sfx')}</dt>
              <dd className="break-words">{s.sfxCue}</dd>
            </>
          ) : null}
        </dl>
      </details>
    </li>
  );
}

/** Read-only screenplay viewer (PLAN-NEXT B8). */
function ScreenplayView({ data, open }: { data: ScreenplayResponse; open: boolean }) {
  const t = useT();
  const sp = data.screenplay;
  const warnings = data.warnings ?? [];
  return (
    <section aria-labelledby="sp-title" className="mt-8">
      <details className="card p-4" open={open}>
        <summary className="cursor-pointer">
          <h2 id="sp-title" className="h2 inline">
            {t('episode.screenplay')}
          </h2>
        </summary>
        <div className="mt-3">
          <p className="h3">{sp.title}</p>
          {sp.logline ? <p className="mt-1 italic">{sp.logline}</p> : null}
          {warnings.length > 0 ? (
            <div className="mt-3 tone-warn" role="note">
              <p className="font-semibold">{t('sp.warnings')}</p>
              <ul className="list-disc pl-5 text-sm">
                {warnings.map((w) => (
                  <li key={w}>{warningText(t, w)}</li>
                ))}
              </ul>
              <p className="text-sm muted">{t('sp.warningsNote')}</p>
            </div>
          ) : null}
          <h3 className="h3 mt-4">{t('episode.styleBible')}</h3>
          <p className="text-sm">{t('episode.styleLine', { palette: sp.styleBible.palette, lenses: sp.styleBible.lenses, lighting: sp.styleBible.lighting })}</p>
          {sp.styleBible.rules.length > 0 ? (
            <ul className="list-disc pl-5 text-sm">
              {sp.styleBible.rules.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : null}
          <h3 className="h3 mt-4">{t('episode.characters')}</h3>
          <ul className="list-disc pl-5 text-sm">
            {sp.characters.map((c) => (
              <li key={c.id}>
                <strong>{c.name}</strong>: {c.visualDescription}
              </li>
            ))}
          </ul>
          {sp.chunks.map((c) => (
            <div key={c.idx} className="mt-5">
              <h3 className="h3">
                {t('episode.chunk', { n: c.idx + 1 })}: {c.act}{' '}
                <span className="text-sm font-normal muted">
                  {t('sp.chunkLen', { shots: c.shots.length, sec: c.shots.reduce((a, s) => a + s.durationSec, 0) })}
                </span>
              </h3>
              <ol className="mt-2 grid gap-2 lg:grid-cols-2">
                {c.shots.map((s) => (
                  <ShotItem key={s.id} s={s} sp={sp} />
                ))}
              </ol>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}

function CostPanel({ id, onConfirmed }: { id: string; onConfirmed: () => void }) {
  const t = useT();
  const [est, setEst] = useState<EstimateResponse | null>(null);
  const [ack, setAck] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<EstimateResponse>('GET', `/admin/episodes/${id}/estimate`)
      .then(setEst)
      .catch((e: unknown) => setError(errorText(t, e)));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!est) return <ErrorText>{error}</ErrorText>;
  const { estimate: e, caps } = est;
  return (
    <Card as="section" accent aria-labelledby="cost-title" className="mt-6 p-5">
      <h2 id="cost-title" className="h2">
        {t('cost.title')}
      </h2>
      {e.mock ? <p className="mt-1 tone-warn">{t('cost.mock')}</p> : null}
      <div className="mt-4">
        <Table caption={t('cost.caption')} captionHidden>
          <thead>
            <tr>
              <th scope="col">{t('cost.col.step')}</th>
              <th scope="col">{t('cost.col.count')}</th>
              <th scope="col">{t('cost.col.credits')}</th>
              <th scope="col">{t('cost.col.usd')}</th>
            </tr>
          </thead>
          <tbody>
            {e.lines.map((l) => (
              <tr key={l.step}>
                <th scope="row" className="font-normal">
                  {t.dyn(`estimate.line.${l.step}`, l.step, l.params)}
                  {l.freeInRelax ? <span className="ml-2 tone-ok">{t('cost.freeInRelax')}</span> : null}
                </th>
                <td>{l.count}</td>
                <td>{l.credits}</td>
                <td>{usd(l.usdMicros)}</td>
              </tr>
            ))}
            <tr className="font-semibold">
              <th scope="row">{t('cost.total')}</th>
              <td />
              <td>{e.total.credits}</td>
              <td>{usd(e.total.usdMicros)}</td>
            </tr>
            <tr className="muted">
              <th scope="row" className="font-normal">
                {t('cost.worstCase')}
              </th>
              <td />
              <td>{e.worstCase.credits}</td>
              <td>{usd(e.worstCase.usdMicros)}</td>
            </tr>
          </tbody>
        </Table>
      </div>
      <p className="mt-3 text-sm">{t('cost.caps', { credits: caps.credits, usd: usd(caps.usdMicros) })}</p>
      {est.day ? <p className="mt-1 text-sm">{t('cost.dayCap', { spent: est.day.spent, cap: est.day.cap, remaining: est.day.remaining })}</p> : null}
      {est.waitReason ? (
        <p className="mt-2 tone-warn" role="status">
          {t(est.waitReason === 'over_film_cap' ? 'cost.waitFilmCap' : 'cost.waitDayCap')}
        </p>
      ) : null}
      <ClaudeUsage llm={est.llm} />
      <ul className="mt-2 list-disc pl-5 text-sm muted">
        {e.assumptions.map((a) => (
          <li key={a}>{t.dyn(`estimate.assumption.${a}`, a)}</li>
        ))}
      </ul>
      {!est.overCap && e.worstCase.credits > caps.credits ? (
        <p className="mt-3 tone-warn" role="status">
          {t('cost.worstOverCap', { credits: e.worstCase.credits })}
        </p>
      ) : null}
      {est.overCap ? (
        <p className="mt-3 tone-bad" role="alert">
          {t('cost.overCap')}
        </p>
      ) : null}
      <div className="mt-4">
        <Checkbox id="ack" label={t('cost.ack')} checked={ack} onChange={(ev) => setAck(ev.target.checked)} />
      </div>
      <ErrorText>{error}</ErrorText>
      <Button
        className="mt-4"
        busy={busy}
        disabled={!ack || est.overCap}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await api('POST', `/admin/episodes/${id}/confirm-cost`, { acknowledged: true });
            onConfirmed();
          } catch (err) {
            setError(errorText(t, err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('cost.confirm')}
      </Button>
    </Card>
  );
}

/** Chips per stage from the shot's step rows (both image steps count as one chip). */
const CHIP_OF: Record<string, string> = { VOICE: 'VOICE', START_FRAME: 'IMAGES', END_FRAME: 'IMAGES', VIDEO: 'VIDEO', LIPSYNC: 'LIPSYNC', QA: 'QA', MIX: 'MIX' };
const CHIP_ORDER = ['VOICE', 'IMAGES', 'VIDEO', 'LIPSYNC', 'QA', 'MIX'];
const STATE_RANK: Record<string, number> = { FAILED: 3, RUNNING: 2, PENDING: 1, DONE: 0 };
const STATE_TONE: Record<string, Tone> = { DONE: 'ok', RUNNING: 'active', PENDING: 'neutral', FAILED: 'bad' };

export function shotChips(steps: ShotView['steps']): { chip: string; state: string }[] {
  const latest = new Map<string, { attempt: number; state: string }>();
  for (const st of steps) {
    const chip = CHIP_OF[st.step];
    if (!chip) continue;
    const state = st.status === 'SUBMITTED' ? 'RUNNING' : st.status === 'SKIPPED' ? 'DONE' : st.status;
    const prev = latest.get(chip);
    if (!prev || st.attempt > prev.attempt || (st.attempt === prev.attempt && (STATE_RANK[state] ?? 0) > (STATE_RANK[prev.state] ?? 0))) {
      latest.set(chip, { attempt: st.attempt, state });
    }
  }
  return CHIP_ORDER.filter((c) => latest.has(c)).map((c) => ({ chip: c, state: latest.get(c)!.state }));
}

/** Shot errors may start with a code (`line_too_long: ...`) the UI translates; the rest is the English detail. */
function shotError(t: ReturnType<typeof useT>, error: string): { title: string | null; detail: string } {
  const m = /^([a-z_]+): (.*)$/s.exec(error);
  if (!m) return { title: null, detail: error };
  return { title: t.dyn(`shoterr.${m[1]}`, m[1]!), detail: m[2]! };
}

function ShotCell({ s, paused, onRetry }: { s: ShotView; paused: boolean; onRetry: (id: string) => void }) {
  const t = useT();
  const err = s.error ? shotError(t, s.error) : null;
  return (
    <li className="card p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{t('episode.shot', { n: s.seq })}</span>
        <span className="muted">{t('progress.shotLine', { kind: kindLabel(t, s.kind), sec: s.finalSec ?? s.plannedSec })}</span>
      </div>
      <p className="mt-1 truncate muted" title={s.sceneLocation}>
        {s.sceneLocation}
      </p>
      <div className="step-chips">
        {shotChips(s.steps).map((c) => (
          <Badge key={c.chip} tone={STATE_TONE[c.state] ?? 'neutral'}>
            {t.dyn(`chip.${c.chip}`, c.chip)}
            <span className="sr-only"> ({t.dyn(`chip.state.${c.state}`, c.state)})</span>
          </Badge>
        ))}
        {paused && s.status !== 'READY' && s.status !== 'FAILED' ? <Badge tone="warn">{t('chip.paused')}</Badge> : null}
        {s.status === 'READY' || s.status === 'FAILED' ? <Badge tone={shotTone(s.status)}>{shotStatusLabel(t, s.status)}</Badge> : null}
      </div>
      {err ? (
        <p className="mt-2 tone-bad">
          {err.title ? <strong>{err.title} </strong> : null}
          <span className="text-ink">
            <span className="muted">{t('common.details')}:</span> {err.detail}
          </span>
        </p>
      ) : null}
      {s.warning ? <p className="mt-2 tone-warn">{t('episode.warning', { text: t.dyn(`shot.warning.${s.warning}`, s.warning) })}</p> : null}
      {s.status === 'FAILED' ? (
        <Button variant="ghost" wide className="mt-2" onClick={() => onRetry(s.id)}>
          {t('episode.retryShot', { n: s.seq })}
        </Button>
      ) : null}
    </li>
  );
}

/** Per chunk and shot progress (E4): beside the player from 1024 px, a <details> under it on phones. */
function ProgressPanel({ d, paused, onRetry }: { d: EpisodeDetail; paused: boolean; onRetry: (id: string) => void }) {
  const t = useT();
  const [wide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1024px)').matches);
  return (
    <details className="card p-4" open={wide || undefined}>
      <summary className="cursor-pointer">
        <h2 id="progress-title" className="h2 inline">
          {t('progress.panel')}
        </h2>
      </summary>
      {d.chunks.length === 0 ? <p className="mt-2 muted">{t('episode.noShots')}</p> : null}
      {d.chunks.map((c) => {
        const shots = d.shots.filter((s) => s.chunkId === c.id).sort((a, b) => a.seq - b.seq);
        const ready = shots.filter((s) => s.status === 'READY').length;
        return (
          <div key={c.id} className="mt-4">
            <h3 className="h3">
              {t('episode.chunk', { n: c.idx + 1 })}
              {c.act ? ` · ${c.act}` : ''} — {chunkStatusLabel(t, c.status)} {t('episode.chunkReady', { ready, total: shots.length })}
            </h3>
            <ul className="mt-2 grid gap-2 max-h-[70vh] overflow-y-auto">
              {shots.map((s) => (
                <ShotCell key={s.id} s={s} paused={paused} onRetry={onRetry} />
              ))}
            </ul>
          </div>
        );
      })}
    </details>
  );
}

/** Translated reason (code) with the English free-text detail under a "Details" label. */
function Reason({ e }: { e: Episode }) {
  const t = useT();
  const paused = e.status.startsWith('PAUSED_') && (e.pauseCode || e.pauseReason);
  const failed = e.errorCode || e.error;
  if (!paused && !failed) return null;
  const code = paused ? e.pauseCode : e.errorCode;
  const detail = paused ? e.pauseReason : e.error;
  const title = paused ? t.dyn(`pause.${code ?? ''}`, t('pause.generic')) : t.dyn(`fail.${code ?? ''}`, t('fail.generic'));
  return (
    <div className={`mt-3 ${paused ? 'tone-warn' : 'tone-bad'}`} role="status">
      <strong>{title}</strong>
      {detail ? (
        <p className="mt-1 text-sm text-ink">
          <span className="muted">{t('common.details')}:</span> {detail}
        </p>
      ) : null}
    </div>
  );
}

export function EpisodePage() {
  const t = useT();
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [d, setD] = useState<EpisodeDetail | null>(null);
  const [sp, setSp] = useState<ScreenplayResponse | null>(null);
  const [error, setError] = useState('');
  const [announce, setAnnounce] = useState('');
  const [confirm, setConfirm] = useState<'cancel' | 'delete' | null>(null);
  useTitle(d ? (d.episode.title ?? t('episode.untitled')) : t('episode.untitled'));

  const load = useCallback(() => {
    api<EpisodeDetail>('GET', `/admin/episodes/${id}`)
      .then((r) => {
        setD((prev) => {
          if (prev && prev.episode.status !== r.episode.status) setAnnounce(r.episode.status);
          return r;
        });
      })
      .catch((e: unknown) => setError(errorText(t, e)));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    load();
  }, [load]);
  const hasScreenplay = d ? d.chunks.length > 0 : false;
  useEffect(() => {
    if (hasScreenplay && !sp) api<ScreenplayResponse>('GET', `/admin/episodes/${id}/screenplay`).then(setSp).catch(() => {});
  }, [hasScreenplay, id, sp]);
  const refresh = useThrottled(load, 300);
  // The admin cookie is scoped to /api/admin: the admin stream carries every event; this page takes its episode's.
  useEventStream('/admin/events', d?.lastEventId ?? null, (ev) => {
    if (ev.episodeId === id) refresh();
  });

  async function act(path: string, method: 'POST' | 'DELETE' = 'POST') {
    setError('');
    try {
      await api(method, path);
      if (method === 'DELETE') navigate(-1);
      else load();
    } catch (err) {
      setError(errorText(t, err));
    }
  }

  if (!d) return <p className="muted">{error || t('common.loading')}</p>;
  const e = d.episode;
  const paused = e.status.startsWith('PAUSED_');
  const active = ['QUEUED', 'SCRIPTING', 'AWAITING_COST_CONFIRM', 'GENERATING'].includes(e.status);
  const deletable = ['COMPLETED', 'FAILED', 'CANCELLED', 'DRAFT'].includes(e.status);
  // Claude declined: re-running the same idea is not offered; the one action is a new idea.
  const declined = e.status === 'FAILED' && (e.errorCode === 'declined' || e.errorCode === 'declined_crisis');
  // A failed shot stops the published film at that point (REVIEW-PHASE3 item 2): say so, with its Retry.
  const blocked = e.status === 'GENERATING' || paused ? blockingShot(d.shots) : null;
  const retryShot = (sid: string) => void act(`/admin/shots/${sid}/retry`);

  return (
    <div>
      <p className="sr-only-focusable" aria-live="polite" role="status">
        {announce ? t('episode.newStatus', { status: episodeStatusLabel(t, announce as Episode['status']) }) : ''}
      </p>
      <h1 className="h1">{e.title ?? t('episode.untitled')}</h1>
      <p className="mt-2 max-w-3xl muted break-words">{e.prompt}</p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Badge tone={episodeTone(e.status)}>{episodeStatusLabel(t, e.status)}</Badge>
        <span className="text-sm muted">
          {t('episode.steps', { done: d.stepsSummary.done, running: d.stepsSummary.running, failed: d.stepsSummary.failed })}
        </span>
      </div>
      <Reason e={e} />
      {e.errorCode === 'declined_crisis' ? <CrisisBox /> : null}
      {declined ? (
        <p className="mt-3">
          <Link to="/new" className="btn">
            {t('sp.newIdea')}
          </Link>
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        {active ? (
          <Button variant="ghost" onClick={() => act(`/admin/episodes/${id}/pause`)}>
            {t('episode.pause')}
          </Button>
        ) : null}
        {paused ? <Button onClick={() => act(`/admin/episodes/${id}/resume`)}>{t('episode.resume')}</Button> : null}
        {e.status === 'FAILED' && !declined ? <Button onClick={() => act(`/admin/episodes/${id}/retry`)}>{t('episode.retry')}</Button> : null}
        {active || paused || e.status === 'FAILED' ? (
          <Button variant="danger" onClick={() => setConfirm('cancel')}>
            {t('episode.cancel')}
          </Button>
        ) : null}
        {deletable ? (
          <Button variant="danger" onClick={() => setConfirm('delete')}>
            {t('episode.delete')}
          </Button>
        ) : null}
      </div>
      <ErrorText>{error}</ErrorText>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'delete' ? t('episode.deleteTitle') : t('episode.cancelTitle')}
        body={confirm === 'delete' ? t('episode.deleteBody') : t('episode.cancelBody')}
        confirmLabel={confirm === 'delete' ? t('episode.delete') : t('episode.cancel')}
        cancelLabel={t('common.keep')}
        onConfirm={() => void (confirm === 'delete' ? act(`/admin/episodes/${id}`, 'DELETE') : act(`/admin/episodes/${id}/cancel`))}
        onClose={() => setConfirm(null)}
      />

      {blocked ? (
        <div className="card card-bad mt-4 flex flex-wrap items-center justify-between gap-3 p-4" role="alert">
          <p>
            <strong className="tone-bad">
              <span aria-hidden="true">✕ </span>
              {shotStatusLabel(t, 'FAILED')}
            </strong>{' '}
            {t('episode.blocked', { n: blocked.seq })}
          </p>
          <Button onClick={() => retryShot(blocked.id)}>{t('episode.retryShot', { n: blocked.seq })}</Button>
        </div>
      ) : null}

      {d.screenplayProgress ? <ScriptingProgress p={d.screenplayProgress} /> : null}
      {d.screenplayProgress ? <ClaudeUsage llm={d.llm ?? null} /> : null}
      {e.status === 'AWAITING_COST_CONFIRM' ? <CostPanel id={id} onConfirmed={load} /> : null}
      {sp && e.status === 'AWAITING_COST_CONFIRM' ? <ScreenplayView data={sp} open /> : null}

      {e.status !== 'AWAITING_COST_CONFIRM' && d.chunks.length > 0 ? (
        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] lg:items-start">
          <Card as="section" aria-labelledby="player-title" className="p-5">
            <h2 id="player-title" className="h2">
              {t('episode.player')}
            </h2>
            <div className="mt-3">
              {e.playable && d.media.segments > 0 ? (
                // PLAN-WATCH: the film plays on its own watch page; this page keeps the production controls.
                <div className={`watch-cta ${e.aspect === '9:16' ? 'mx-auto aspect-[9/16] max-h-[60vh]' : 'aspect-video'}`}>
                  <Link to={`/watch/e/${id}`} className="btn player-big">
                    {t('watch.open')}
                  </Link>
                </div>
              ) : (
                <div className={`flex items-center justify-center rounded-[4px] border border-dashed border-field bg-bg muted ${e.aspect === '9:16' ? 'mx-auto aspect-[9/16] max-h-[60vh]' : 'aspect-video'}`}>
                  <p className={`p-4 text-center ${blocked ? 'tone-bad' : ''}`}>
                    {blocked
                      ? t('episode.blocked', { n: blocked.seq })
                      : e.playable
                      ? t('player.noMedia')
                      : t('episode.notPlayable', { sec: Math.round(d.media.thresholdMs / 1000), ready: Math.round(d.media.availableMs / 1000) })}
                  </p>
                </div>
              )}
            </div>
          </Card>
          <ProgressPanel d={d} paused={paused} onRetry={retryShot} />
        </div>
      ) : null}

      {sp && e.status !== 'AWAITING_COST_CONFIRM' ? <ScreenplayView data={sp} open={false} /> : null}
    </div>
  );
}
