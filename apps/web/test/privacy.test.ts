import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/lib/i18n';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { LoginPage } from '../src/pages/Login';
import { PrivacyPage } from '../src/pages/Privacy';

const SRC = new URL('../src/', import.meta.url);
const render = (el: Parameters<typeof h>[0], path: string) =>
  renderToStaticMarkup(h(MemoryRouter, { initialEntries: [path] }, h(I18nProvider, null, h(el as never))));

describe('privacy notice', () => {
  it('is a public route (outside RequireAuth) and the page makes no API call', () => {
    const main = readFileSync(new URL('main.tsx', SRC), 'utf8');
    expect(main.indexOf('path="/privacy"')).toBeGreaterThan(-1);
    expect(main.indexOf('path="/privacy"')).toBeLessThan(main.indexOf('<RequireAuth />'));
    expect(readFileSync(new URL('pages/Privacy.tsx', SRC), 'utf8')).not.toMatch(/lib\/api|fetch\(/);
  });

  it('says what the owner asked, in EN and RO, with no personal or company details', () => {
    for (const dict of [en, ro] as Record<string, string>[]) {
      const text = Object.entries(dict).filter(([k]) => k.startsWith('privacy.')).map(([, v]) => v).join(' ');
      expect(text).toMatch(/Anthropic/);
      expect(text).toMatch(/(image|imagine)/);
      expect(text).toMatch(/(voice|voce)/);
      expect(text).toMatch(/(fiction|ficțiune)/);
      expect(text).toMatch(/(cookie)/);
      expect(text).toMatch(/(tracking|urmărire)/);
      // the server log keeps the address and requested path of every request (not only failed sign-ins)
      expect(text).toMatch(/(every request|fiecare cerere)/);
      expect(text).toMatch(/IP/);
      expect(text).toMatch(/(not automatically deleted|nu se șterge automat)/);
      expect(text).toMatch(/Cloudflare/);
      expect(text).not.toMatch(/(failed sign-in attempt|încercări de autentificare eșuate)/);
      expect(text).toMatch(/(Delete an episode|Șterge un episod)/);
      expect(text).toMatch(/(person who gave you the link|persoanei care ți-a dat linkul)/);
      expect(text).not.toMatch(/@|\bSRL\b|\bCUI\b|\bS\.R\.L\b|https?:|\+\d/);
    }
    const html = render(PrivacyPage, '/privacy');
    expect(html).toContain('<h1 class="h1">Privacy</h1>');
    expect(html).toMatch(/href="\/login"/);
    expect(html).not.toMatch(/nav-row|nav-signout/); // minimal nav: nothing that needs a session
  });

  it('the login form carries a one-line notice linking to /privacy', () => {
    const html = render(LoginPage, '/login');
    expect(html).toContain(en['login.notice']);
    expect(html).toMatch(/<a [^>]*href="\/privacy"[^>]*>Privacy<\/a>/);
  });
});
