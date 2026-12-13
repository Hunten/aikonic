/**
 * Cancel while waiting for approval (owner correction 2026-12-12). `POST /api/episodes` answers with a `cancelToken`
 * bound to this site session; it is kept in localStorage per episode, and only this browser can then cancel the film
 * while it waits for the admin's cost approval. An older server sends no token: nothing is stored, no button shows.
 */
const KEY = (id: string) => `aikonic.cancel.${id}`;
const TOKEN_RE = /^[0-9a-f]{40}$/;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
function store(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Called by the API client after a successful creation. */
export function rememberCancelToken(response: unknown, s: Store | null = store()): void {
  const r = response as { episode?: { id?: unknown }; cancelToken?: unknown } | null;
  const id = r?.episode?.id;
  const token = r?.cancelToken;
  if (!s || typeof id !== 'string' || typeof token !== 'string' || !TOKEN_RE.test(token)) return;
  try {
    s.setItem(KEY(id), token);
  } catch {
    /* storage full or blocked: the button just does not show */
  }
}

export function cancelTokenFor(id: string, s: Store | null = store()): string | null {
  try {
    const v = s?.getItem(KEY(id)) ?? null;
    return v && TOKEN_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function forgetCancelToken(id: string, s: Store | null = store()): void {
  try {
    s?.removeItem(KEY(id));
  } catch {
    /* ignore */
  }
}
