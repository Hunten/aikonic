import { useCallback } from 'react';
import { FlipCard, Footer, TplHero } from '../components/ui';
import { useT, useTitle } from '../lib/i18n';
import { monEn, type MonKey } from '../lib/i18n/mon.en';
import { monRo } from '../lib/i18n/mon.ro';
import { MON_BRANDS, MON_VIEWERS, monKey, type MonCard } from '../lib/monetising';

/** Page strings from the lazy dictionaries (mon.en.ts / mon.ro.ts), in the current language. */
function useMonT(): (key: MonKey) => string {
  const t = useT();
  return useCallback((key: MonKey) => (t.lang === 'ro' ? monRo : monEn)[key], [t]);
}

/**
 * Monetising: the owner's concept page (`monetising-4.html`), for signed-in users. It describes ideas only: no
 * payment buttons, no claim that these features exist; the footer says "Concept page" and credits the photos.
 */
function Icon({ icon }: { icon: MonCard['icon'] }) {
  return (
    <svg className="i" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      {icon.rect?.map((r, i) => <rect key={`r${i}`} {...r} />)}
      {icon.circle?.map((c, i) => <circle key={`c${i}`} {...c} />)}
      {icon.path?.map((d, i) => <path key={`p${i}`} d={d} />)}
    </svg>
  );
}

function Card({ c }: { c: MonCard }) {
  const t = useMonT();
  return (
    <FlipCard
      focusable
      className="mon-card"
      front={
        <>
          <img className="f-img" src={c.img} alt="" loading="lazy" decoding="async" />
          <Icon icon={c.icon} />
          <h3>{t(monKey(c, 'title'))}</h3>
          <p>{t(monKey(c, 'short'))}</p>
        </>
      }
      back={
        <>
          <p className="k-title" aria-hidden="true">
            {t(monKey(c, 'title'))}
          </p>
          <p>{t(monKey(c, 'long'))}</p>
        </>
      }
    />
  );
}

export function MonetisingPage() {
  const t = useMonT();
  const app = useT();
  useTitle(app('nav.monetising'));
  return (
    <>
      <TplHero>{t('mon.title')}</TplHero>
      <main id="main" tabIndex={-1} className="tpl-main">
        <h2 id="mon-viewers">{t('mon.viewers')}</h2>
        <ul className="g v" aria-labelledby="mon-viewers">
          {MON_VIEWERS.map((c) => (
            <Card key={c.id} c={c} />
          ))}
        </ul>
        <h2 id="mon-brands">{t('mon.brands')}</h2>
        <p className="note">{t('mon.brandsNote')}</p>
        <ul className="g b" aria-labelledby="mon-brands">
          {MON_BRANDS.map((c) => (
            <Card key={c.id} c={c} />
          ))}
        </ul>
      </main>
      <Footer credits={t('mon.footer')} />
    </>
  );
}
