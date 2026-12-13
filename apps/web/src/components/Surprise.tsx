import { useT } from '../lib/i18n';
import { waitText } from '../lib/errors';
import { ApiError } from '../lib/api';

/** The "Surprise me" button (a secondary action: the primary one stays "Make it now" / "Continue"). */
export function SurpriseButton({ busy, onClick, className = '' }: { busy: boolean; onClick: () => void; className?: string }) {
  const t = useT();
  return (
    <button type="button" className={`btn btn-ghost btn-surprise ${className}`} onClick={onClick} disabled={busy} aria-busy={busy || undefined} title={t('surprise.label')}>
      <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4zM18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z" />
      </svg>
      <span>{busy ? t('surprise.busy') : t('surprise.button')}</span>
    </button>
  );
}

/** Status line under the field (polite live region): the error, or that a new idea is in the field. */
export function SurpriseStatus({ error, done, id }: { error: unknown; done: boolean; id?: string }) {
  const t = useT();
  let text = '';
  if (error instanceof ApiError && error.code.startsWith('surprise_limit_')) {
    text = t.dyn(`error.${error.code}`, t('error.surprise_failed'), { limit: error.details.limit ?? '?', wait: waitText(t, error.details.retryAfterSec ?? 600) });
  } else if (error instanceof ApiError && error.code !== 'error') text = t.dyn(`error.${error.code}`, t('error.surprise_failed'));
  // Not an answer of our server (proxy page, dropped connection): the connection text, never "no idea".
  else if (error) text = t('error.surprise_connection');
  return (
    <div aria-live="polite" id={id}>
      {text ? <p className="limit-note mt-2">{text}</p> : null}
      {!text && done ? <p className="sr-only">{t('surprise.done')}</p> : null}
    </div>
  );
}
