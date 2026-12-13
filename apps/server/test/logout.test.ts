import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminLogin, harness, JSON_HEADERS, login, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  h = await harness({}, { startRunner: false });
});
afterEach(async () => {
  await h.close();
});

const me = async (cookie: string) => (await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode;
const logout = (cookie: string) => h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...JSON_HEADERS, cookie } });

describe('sign out ends only the caller session (M2)', () => {
  it('B signs out: B (and a copy of B) is refused, A keeps working', async () => {
    const a = await login(h.app);
    const b = await login(h.app);
    expect(await me(a)).toBe(200);
    expect(await me(b)).toBe(200);
    expect((await logout(b)).statusCode).toBe(204);
    expect(await me(b)).toBe(401);
    expect(await me(a)).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/api/episodes', headers: { cookie: a } })).statusCode).toBe(200);
    // Signing out twice or without a cookie changes nothing for A.
    expect((await logout(b)).statusCode).toBe(204);
    expect((await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: JSON_HEADERS })).statusCode).toBe(204);
    expect(await me(a)).toBe(200);
  });

  it('expired revocations are pruned on the next sign out', async () => {
    h.db.run('INSERT INTO revoked_sessions (sid, expires_at) VALUES (?, ?)', 'old', 1);
    await logout(await login(h.app));
    expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM revoked_sessions WHERE sid = 'old'")?.n).toBe(0);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM revoked_sessions')?.n).toBe(1);
  });

  it('admin "sign out all sessions" ends every site session, keeps the admin one; new logins work', async () => {
    const a = await login(h.app);
    const b = await login(h.app);
    const both = await adminLogin(h.app, a);
    // A site session alone cannot do it.
    const denied = await h.app.inject({ method: 'POST', url: '/api/admin/sessions/revoke-all', headers: { ...JSON_HEADERS, cookie: b } });
    expect(denied.statusCode).toBe(401);
    expect(await me(b)).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    const res = await h.app.inject({ method: 'POST', url: '/api/admin/sessions/revoke-all', headers: { ...JSON_HEADERS, cookie: both } });
    expect(res.statusCode).toBe(200);
    expect(await me(a)).toBe(401);
    expect(await me(b)).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/auth/me', headers: { cookie: both } })).statusCode).toBe(200);
    expect(await me(await login(h.app))).toBe(200);
  });
});
