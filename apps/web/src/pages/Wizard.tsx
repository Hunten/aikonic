import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { SurpriseButton, SurpriseStatus } from '../components/Surprise';
import { useSurprise } from '../lib/surprise';
import { submitOnEnter, useAutoGrow } from '../lib/autogrow';
import { useLocation, useNavigate } from 'react-router';
import { Button, Card, ErrorText, RadioCards, Select, TextArea } from '../components/ui';
import { api, type AppConfig, type CreateQuota, type Episode } from '../lib/api';
import { createLimitText, errorText } from '../lib/errors';
import type { MessageKey } from '../lib/i18n/en';
import { useT, useTitle } from '../lib/i18n';

type Brief = { prompt: string; genre: string; visualStyle: string; targetSec: number; language: string; aspect: string };
const STEPS: MessageKey[] = ['wizard.step.idea', 'wizard.step.genre', 'wizard.step.style', 'wizard.step.settings'];

export function WizardPage() {
  const t = useT();
  useTitle(t('wizard.title'));
  const location = useLocation();
  // "Make it now" on Home passes the idea in router state (never in the URL).
  const fromHome = ((location.state as { idea?: unknown } | null)?.idea ?? '') as string;
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [step, setStep] = useState(0);
  const [brief, setBrief] = useState<Brief>({
    prompt: typeof fromHome === 'string' ? fromHome.slice(0, 600) : '',
    genre: '',
    visualStyle: '',
    targetSec: 60,
    language: 'ro',
    aspect: '16:9',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const navigate = useNavigate();
  const promptMax = cfg?.promptMax ?? 600;
  // "Surprise me" on step 1: the idea goes into the field (editable, never submitted); the genre if one was chosen.
  const putIdea = useCallback(
    (text: string) => {
      setBrief((b) => ({ ...b, prompt: text.slice(0, promptMax) }));
      document.getElementById('prompt')?.focus();
    },
    [promptMax],
  );
  const surprise = useSurprise(t.lang, brief.genre || null, putIdea);
  // The whole idea stays visible: the textarea grows with the text (Enter = Continue, Shift+Enter = new line).
  const promptRef = useAutoGrow(step === 0 && cfg ? brief.prompt : '');

  // Creation limit (L1): told up front, before the visitor fills in four steps. An older server without the
  // endpoint (404) or a network error shows nothing here; the POST still reports the limit.
  const [limitNote, setLimitNote] = useState('');
  useEffect(() => {
    api<AppConfig>('GET', '/config').then(setCfg).catch((e: unknown) => setLoadError(e));
    api<CreateQuota>('GET', '/create-quota')
      .then((q) => setLimitNote(q.block ? createLimitText(t, q.block.code, q.block.limit, q.block.retryAfterSec) : ''))
      .catch(() => {});
  }, [t]);
  useEffect(() => {
    heading.current?.focus();
  }, [step, cfg !== null]);

  if (!cfg) return <p className="muted">{loadError ? errorText(t, loadError) : t('common.loading')}</p>;
  const set = <K extends keyof Brief>(k: K, v: Brief[K]) => setBrief((b) => ({ ...b, [k]: v }));
  const promptLen = brief.prompt.trim().length;
  const valid = [promptLen >= cfg.promptMin && promptLen <= cfg.promptMax, brief.genre !== '', brief.visualStyle !== '', true][step];
  const last = step === STEPS.length - 1;
  const genreLabel = (id: string) => t.dyn(`genre.${id}`, id);
  const styleLabel = (id: string) => t.dyn(`style.${id}`, id);
  const durationLabel = (v: number) => t.dyn(`duration.${v}`, String(v));
  const langLabel = (id: string) => t.dyn(`lang.${id}`, id);
  const aspectLabel = (id: string) => t.dyn(`aspect.${id}`, id);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (!valid) {
      setError(step === 0 ? t('wizard.promptRange', { min: cfg!.promptMin, max: cfg!.promptMax }) : t('wizard.pickOne'));
      return;
    }
    if (!last) {
      setStep(step + 1);
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ episode: Episode }>('POST', '/episodes', { ...brief, prompt: brief.prompt.trim() });
      navigate(`/watch/e/${res.episode.id}`);
    } catch (err) {
      setError(errorText(t, err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="page-narrow mx-auto" noValidate>
      <p className="muted">{t('wizard.stepOf', { n: step + 1, total: STEPS.length })}</p>
      <ol className="steps-bar mt-2 flex gap-2" aria-label={t('wizard.stepsLabel')}>
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? 'step' : undefined} data-done={i <= step} className={`flex-1 pt-1 text-sm ${i <= step ? '' : 'muted'}`}>
            {t(s)}
          </li>
        ))}
      </ol>
      <h1 ref={heading} tabIndex={-1} className="h1 mt-6">
        {t(STEPS[step]!)}
      </h1>
      {limitNote ? (
        <p className="limit-note mt-3" role="status">
          {limitNote}
        </p>
      ) : null}

      {step === 0 ? (
        <TextArea
          className="mt-5"
          id="prompt"
          ref={promptRef}
          rows={3}
          onKeyDown={submitOnEnter}
          label={t('wizard.promptLabel')}
          value={brief.prompt}
          maxLength={cfg.promptMax}
          onChange={(e) => set('prompt', e.target.value)}
          required
          help={t('wizard.promptHelp', { len: promptLen, max: cfg.promptMax, min: cfg.promptMin })}
        />
      ) : null}
      {step === 0 && surprise.shown ? (
        <div className="mt-3">
          <SurpriseButton busy={surprise.busy} onClick={surprise.run} />
          <SurpriseStatus error={surprise.error} done={surprise.done} />
        </div>
      ) : null}
      {step === 1 ? (
        <RadioCards legend={t('wizard.pickGenre')} name="genre" value={brief.genre} onChange={(v) => set('genre', v)} options={cfg.genres.map((g) => ({ value: g.id, label: genreLabel(g.id) }))} />
      ) : null}
      {step === 2 ? (
        <RadioCards
          legend={t('wizard.pickStyle')}
          name="visualStyle"
          value={brief.visualStyle}
          onChange={(v) => set('visualStyle', v)}
          options={cfg.visualStyles.map((g) => ({ value: g.id, label: styleLabel(g.id) }))}
        />
      ) : null}
      {step === 3 ? (
        <>
          {/* Every film is a 60-second trailer (DECISIONS 2026-12-12): no length choice. */}
          <Select
            className="mt-5"
            id="language"
            label={t('wizard.dialogueLanguage')}
            value={brief.language}
            onChange={(e) => set('language', e.target.value)}
            options={cfg.languages.map((l) => ({ value: l.id, label: langLabel(l.id) }))}
          />
          <RadioCards legend={t('wizard.format')} name="aspect" value={brief.aspect} onChange={(v) => set('aspect', v)} options={cfg.aspects.map((a) => ({ value: a.id, label: aspectLabel(a.id) }))} />
          <Card as="section" aria-labelledby="summary-title" className="mt-6 p-4">
            <h2 id="summary-title" className="h3">
              {t('wizard.summary')}
            </h2>
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="muted">{t('wizard.sum.idea')}</dt>
              <dd className="break-words">{brief.prompt.trim()}</dd>
              <dt className="muted">{t('wizard.sum.genre')}</dt>
              <dd>{genreLabel(brief.genre)}</dd>
              <dt className="muted">{t('wizard.sum.style')}</dt>
              <dd>{styleLabel(brief.visualStyle)}</dd>
              <dt className="muted">{t('wizard.sum.duration')}</dt>
              <dd>{durationLabel(brief.targetSec)}</dd>
              <dt className="muted">{t('wizard.sum.language')}</dt>
              <dd>{langLabel(brief.language)}</dd>
              <dt className="muted">{t('wizard.sum.format')}</dt>
              <dd>{brief.aspect}</dd>
            </dl>
            {/* No cost or credit text for visitors (DECISIONS 2026-12-12); the caps act silently on the server. */}
            {cfg.providerMode === 'mock' ? <p className="mt-3 text-sm muted">{t('wizard.mockNote')}</p> : null}
          </Card>
        </>
      ) : null}

      <div aria-live="assertive">
        <ErrorText>{error}</ErrorText>
      </div>
      <div className="mt-8 flex items-center gap-3">
        {step > 0 ? (
          <Button variant="ghost" onClick={() => setStep(step - 1)}>
            {t('common.back')}
          </Button>
        ) : null}
        <Button type="submit" className="ml-auto" busy={busy}>
          {last ? (busy ? t('wizard.creating') : t('wizard.start')) : t('common.continue')}
        </Button>
      </div>
    </form>
  );
}
