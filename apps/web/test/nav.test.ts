import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Nav } from '../src/components/ui';
import { I18nProvider } from '../src/lib/i18n';

/** Server-rendered markup of the nav at a path (no DOM needed). */
function render(path: string, variant?: 'home' | 'app' | 'minimal'): string {
  return renderToStaticMarkup(h(MemoryRouter, { initialEntries: [path] }, h(I18nProvider, null, h(Nav, { variant }))));
}
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

describe('nav hierarchy (DECISIONS "ierarhia butoanelor din navbar")', () => {
  it('rows as links with chevrons, the current page marked, ONE red primary "New film"', () => {
    const html = render('/lobby');
    expect(count(html, /class="nav-row(?: [^"]*)?"/g)).toBe(3);
    expect(count(html, /class="chev"/g)).toBe(3);
    // Order: Home, My episodes, Monetising; the current one carries aria-current (Home only on "/").
    const rows = [...html.matchAll(/<a [^>]*class="nav-row(?: [^"]*)?"[^>]*>/g)].map((m) => m[0]);
    expect(rows.map((r) => /href="([^"]+)"/.exec(r)![1])).toEqual(['/', '/lobby', '/monetising']);
    expect(rows.map((r) => r.includes('aria-current="page"'))).toEqual([false, true, false]);
    const homeRows = [...render('/').matchAll(/<a [^>]*class="nav-row(?: [^"]*)?"[^>]*>/g)].map((m) => m[0].includes('aria-current="page"'));
    expect(homeRows).toEqual([true, false, false]);
    // Exactly one filled (red) button in the nav: New film -> /new.
    expect(count(html, /class="btn[ "]/g)).toBe(1);
    expect(html).toMatch(/<a [^>]*href="\/new"[^>]*class="btn nav-primary"[^>]*>New film<\/a>|<a [^>]*class="btn nav-primary"[^>]*href="\/new"[^>]*>New film<\/a>/);
    // Language: small RO | EN toggle (buttons with aria-pressed), no dropdown; Sign out is a small ghost text button.
    expect(html).not.toMatch(/<select/);
    expect(html).toMatch(/role="group" aria-label="Language"/);
    expect(count(html, /class="lang-btn" aria-pressed="(true|false)"/g)).toBe(2);
    expect(html.indexOf('lang="ro"')).toBeLessThan(html.indexOf('lang="en"'));
    expect(html).toMatch(/class="nav-signout"/);
    expect(html).not.toMatch(/btn-ghost/);
    // Burger: aria-expanded false and controls the panel.
    const burger = /<button[^>]*class="burger"[^>]*>/.exec(html)![0];
    expect(burger).toMatch(/aria-expanded="false"/);
    const panelId = /aria-controls="([^"]+)"/.exec(burger)![1];
    expect(html).toContain(`id="${panelId}"`);
  });

  it('minimal nav (login, admin, privacy): only the language toggle, no burger, no links', () => {
    const html = render('/login', 'minimal');
    expect(html).not.toMatch(/class="burger"/);
    expect(html).not.toMatch(/nav-row|nav-primary|nav-signout|href=/);
    expect(count(html, /class="lang-btn"/g)).toBe(2);
  });

  it('home variant has the same hierarchy', () => {
    const html = render('/', 'home');
    expect(count(html, /class="btn[ "]/g)).toBe(1);
    expect(count(html, /class="nav-row(?: [^"]*)?"/g)).toBe(3);
  });
});
