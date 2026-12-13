import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/en';
import { ro } from '../src/lib/i18n/ro';
import { adminEn } from '../src/lib/i18n/admin.en';
import { adminRo } from '../src/lib/i18n/admin.ro';

/**
 * Owner decision 2026-12-12: the admin page is known only to the owner. No link or mention anywhere a normal user
 * sees, /admin is reached only by typing the URL, works without the site login, and is a separate lazy chunk.
 */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
}

describe('admin page is hidden from normal users', () => {
  it('no user-facing component links to or names the admin page', () => {
    const userFiles = files(SRC).filter((f) => !f.endsWith(join('pages', 'Admin.tsx')) && !f.includes(join('lib', 'i18n')));
    for (const f of userFiles) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''); // comments are not shown
      expect(code, f).not.toMatch(/to=["'{`]\/admin|href=["'{`]\/admin|navigate\(\s*['"`]\/admin|nav\.admin/);
    }
  });

  it('no EN or RO text outside the admin page itself mentions admin', () => {
    const adminOnly = (k: string) => k.startsWith('admin.') || k === 'error.admin_required';
    for (const dict of [en, ro] as Record<string, string>[]) {
      for (const [k, v] of Object.entries(dict)) if (!adminOnly(k)) expect(v, k).not.toMatch(/admin/i);
    }
  });

  it('/admin is outside RequireAuth (own password screen, no /login redirect) and lazy-loaded', () => {
    const main = readFileSync(join(SRC, 'main.tsx'), 'utf8');
    expect(main).not.toMatch(/^import .*pages\/Admin/m);
    expect(main).toMatch(/lazy\(\(\) => import\('\.\/pages\/Admin'\)/);
    const adminRoute = main.indexOf('path="/admin"');
    const guarded = main.indexOf('<RequireAuth />');
    expect(adminRoute).toBeGreaterThan(-1);
    expect(adminRoute).toBeLessThan(guarded);
    expect(main).not.toMatch(/path="admin"/);
  });

  it('admin strings live only in admin.en.ts / admin.ro.ts, imported only by pages/Admin.tsx (PLAN-PHASE3 E6)', () => {
    for (const dict of [en, ro] as Record<string, string>[]) {
      expect(Object.keys(dict).filter((k) => k.startsWith('admin.') || k === 'error.admin_required')).toEqual([]);
    }
    expect(Object.keys(adminRo).sort()).toEqual(Object.keys(adminEn).sort());
    expect(Object.keys(adminEn).length).toBeGreaterThan(20);
    const importers = files(SRC).filter((f) => /from ['"][./]*(lib\/i18n\/|\.\/)admin\.(en|ro)['"]/.test(readFileSync(f, 'utf8')));
    expect(importers.map((f) => f.slice(SRC.length)).sort()).toEqual([join('lib', 'i18n', 'admin.ro.ts'), join('pages', 'Admin.tsx')]);
  });
});
