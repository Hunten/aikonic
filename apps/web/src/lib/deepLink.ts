/**
 * Where to go after the login (deep links, e.g. a shared watch page). Only an in-app path: one leading slash (never
 * `//host` or `/\host`), no scheme, never the login itself; otherwise the home page.
 */
export function safeFrom(from: unknown): string {
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f]/.test(from)) return '/';
  const path = from.split(/[?#]/)[0]!;
  if (path === '/login' || path.startsWith('/login/')) return '/';
  return from;
}

/** Router state for the redirect to /login: the page the visitor wanted (path + query, no hash). */
export function loginState(pathname: string, search = ''): { from: string } {
  return { from: safeFrom(`${pathname}${search}`) };
}
