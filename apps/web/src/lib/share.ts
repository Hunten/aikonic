/**
 * "Share" on the watch page (DECISIONS 2026-12-12 night, item 11): share only, never a download. The link is the watch
 * page itself (the site stays behind its password: nothing becomes public). A recipient without a session lands on
 * the login and is then taken to this same page (`safeFrom` + the `from` state, see deepLink).
 */

/** Only the two watch routes, canonical: no query, no hash. */
const WATCH_PATH = /^\/watch\/(e\/[0-9a-f-]{36}|l\/[a-z0-9-]{1,64})$/;
export function shareUrl(origin: string, pathname: string): string | null {
  return WATCH_PATH.test(pathname) ? `${origin}${pathname}` : null;
}

export type ShareNav = {
  share?: (data: { title?: string; text?: string; url?: string }) => Promise<void>;
  canShare?: (data: { title?: string; text?: string; url?: string }) => boolean;
  clipboard?: { writeText(text: string): Promise<void> };
};
export type ShareOutcome = 'shared' | 'cancelled' | 'copied' | 'manual';

/**
 * The system share sheet where there is one; the viewer closing it is a cancel (never a copy). Any other failure, or
 * no share sheet, copies the link; a refused clipboard leaves the link in a field to copy by hand.
 */
export async function shareLink(nav: ShareNav, data: { title: string; text: string; url: string }): Promise<ShareOutcome> {
  if (typeof nav.share === 'function' && (typeof nav.canShare !== 'function' || nav.canShare(data))) {
    try {
      await nav.share(data);
      return 'shared';
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return 'cancelled';
      /* not allowed here: copy instead */
    }
  }
  try {
    if (!nav.clipboard) return 'manual';
    await nav.clipboard.writeText(data.url);
    return 'copied';
  } catch {
    return 'manual';
  }
}
