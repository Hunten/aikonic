import { Link } from 'react-router';
import { Footer, Nav, SkipLink } from '../components/ui';
import type { MessageKey } from '../lib/i18n/en';
import { useT, useTitle } from '../lib/i18n';

const SECTIONS: [MessageKey, MessageKey][] = [
  ['privacy.ideaH', 'privacy.idea'],
  ['privacy.fictionH', 'privacy.fiction'],
  ['privacy.cookiesH', 'privacy.cookies'],
  ['privacy.keptH', 'privacy.kept'],
  ['privacy.networkH', 'privacy.network'],
  ['privacy.deleteH', 'privacy.delete'],
  ['privacy.contactH', 'privacy.contact'],
];

/**
 * Public privacy notice (no session needed, no API call). Short and plain for a private, invited demo; not legal
 * advice (PROGRESS: a lawyer should review it before wider use). No personal data or company details on it.
 */
export function PrivacyPage() {
  const t = useT();
  useTitle(t('privacy.title'));
  return (
    <div className="flex min-h-screen flex-col">
      <SkipLink />
      <Nav variant="minimal" />
      <main id="main" tabIndex={-1} className="page w-full flex-1">
        <article className="page-narrow mx-auto privacy">
          <h1 className="h1">{t('privacy.title')}</h1>
          <p className="mt-3">{t('privacy.lead')}</p>
          {SECTIONS.map(([hk, bk]) => (
            <section key={hk} className="mt-6">
              <h2 className="h3">{t(hk)}</h2>
              <p className="mt-1 muted">{t(bk)}</p>
            </section>
          ))}
          <p className="mt-8 text-sm muted">{t('privacy.note')}</p>
          <p className="mt-4">
            <Link to="/login" className="text-link">
              {t('privacy.back')}
            </Link>
          </p>
        </article>
      </main>
      <Footer />
    </div>
  );
}
