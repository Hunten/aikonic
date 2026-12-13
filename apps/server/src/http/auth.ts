import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '@serial/core/db/client';
import { isSessionRevoked, revokeSession } from '@serial/core/db/repos/sessions';
import { getSetting, setSetting } from '@serial/core/db/repos/settings';
import type { Env } from '@serial/core/env';
import { HttpError } from './errors';

export const SESSION_COOKIE = 'ss_session';
export const SESSION_MAX_AGE_SEC = 7 * 24 * 3600;

const WINDOW_MS = 10 * 60 * 1000;

export type LimiterOptions = {
  /** Failures per client key (IPv4 address or IPv6 /64) in the 10-minute window before that key gets 429. */
  perIpMaxFailures: number;
  /** Failures from all clients together in the 10-minute window that trip the short global lock. */
  globalMaxFailures: number;
  /** How long the global lock lasts. */
  globalLockMs: number;
};

/*
 * Login limits (REVIEW-WATCH-LIVE M1). Trade-off, written down honestly:
 * - The jury shares ONE password and it is a guessable slogan, so these limits are its only protection. The
 *   per-client limit (5 failures / 10 min per IPv4 address or IPv6 /64) stops a single machine. An attacker with many
 *   addresses is stopped only by the global cap: `globalMaxFailures` guesses, then everyone waits `globalLockMs`, and
 *   the count starts again after the lock. With the site numbers that is up to ~300 guesses per minute (~430 000 a
 *   day) for an attacker with ~600 rotating client keys per 10 minutes (one IPv6 /48 supplies them): enough to find a
 *   slogan quickly. A long random APP_PASSWORD (and a Cloudflare rate-limit rule on the login routes) is the real fix.
 * - Lockout: the old design (20 failures -> 10 min for everyone) let anyone keep the jury out with ~2 requests a
 *   minute and no password. Now keeping login locked needs ~5 wrong requests a second from fresh client keys; each lock
 *   lasts 60 s and sessions that already exist keep working.
 * - Shared networks: jurors behind one Wi-Fi/NAT address share one bucket, so 5 typos there (with no success in
 *   between) lock that network for up to 10 minutes.
 * - Attempts refused by the per-client block do not count toward the global cap (one address cannot trip it alone).
 * - The client address is the rightmost X-Forwarded-For entry added by cloudflared (`trustProxy: 'loopback'`).
 *   If the tunnel ever showed 127.0.0.1 for everyone, every visitor would share one bucket (check M3 in the review).
 */
/** Site login: 5 failures per client key per 10 min; 300 in total per 10 min -> 60 s lock for everyone. */
export const SITE_LIMITS: LimiterOptions = { perIpMaxFailures: 5, globalMaxFailures: 300, globalLockMs: 60_000 };
/** Admin login (own instance, independent of the site limiter): 5 per client key; 100 in total -> 60 s lock. */
export const ADMIN_LIMITS: LimiterOptions = { perIpMaxFailures: 5, globalMaxFailures: 100, globalLockMs: 60_000 };

function sha256(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/** Constant-time comparison over SHA-256 digests (equal length regardless of input). */
export function passwordMatches(candidate: string, expected: string): boolean {
  return timingSafeEqual(sha256(candidate), sha256(expected));
}

/** Expand an IPv6 address (no zone id) to 8 groups of numbers, or null when it is not valid. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip;
  // A trailing embedded IPv4 (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1]!.split('.').map(Number);
    s = `${s.slice(0, -v4[1]!.length)}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * The limiter key of a client address: an IPv4 address as is; an IPv6 address by its /64 prefix (one customer
 * usually gets a whole /64, so rotating addresses inside it must share one bucket). IPv4-mapped IPv6
 * (`::ffff:a.b.c.d`) counts as the IPv4 address, otherwise every IPv4 client would land in the same /64.
 */
export function limiterKey(ip: string): string {
  const bare = ip.trim().toLowerCase().replace(/%.*$/, '').replace(/^\[|\]$/g, '');
  if (isIP(bare) === 4) return bare;
  if (isIP(bare) !== 6) return bare;
  const g = ipv6Groups(bare);
  if (!g) return bare;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}

/**
 * Failed-login limiter (PLAN section 13, redesigned for M1): N failures per client key in 10 min -> 429 with
 * Retry-After for that key; plus a high global cap with a short lock (see the trade-off above).
 */
export class LoginLimiter {
  private readonly perIp = new Map<string, number[]>();
  private global: number[] = [];
  private lockedUntil = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits: LimiterOptions = SITE_LIMITS,
  ) {}

  private prune(list: number[], t: number): number[] {
    return list.filter((x) => t - x < WINDOW_MS);
  }

  /** Returns seconds to wait if login is currently blocked for this client, else 0. */
  blockedFor(ip: string): number {
    const t = this.now();
    if (this.lockedUntil > t) return Math.ceil((this.lockedUntil - t) / 1000);
    const key = limiterKey(ip);
    const list = this.prune(this.perIp.get(key) ?? [], t);
    if (list.length === 0) this.perIp.delete(key);
    else this.perIp.set(key, list);
    if (list.length >= this.limits.perIpMaxFailures) return Math.max(1, Math.ceil((list[0]! + WINDOW_MS - t) / 1000));
    return 0;
  }

  /** Call only for a wrong password that was actually checked (blocked attempts never reach the comparison). */
  recordFailure(ip: string): void {
    const t = this.now();
    const key = limiterKey(ip);
    const list = this.prune(this.perIp.get(key) ?? [], t);
    list.push(t);
    this.perIp.set(key, list);
    this.global = this.prune(this.global, t);
    this.global.push(t);
    if (this.global.length >= this.limits.globalMaxFailures) {
      this.lockedUntil = t + this.limits.globalLockMs;
      this.global = [];
    }
    // Keep memory bounded if someone rotates many addresses.
    if (this.perIp.size > 10_000) this.perIp.clear();
  }

  recordSuccess(ip: string): void {
    this.perIp.delete(limiterKey(ip));
  }
}

/** Cookie value = issue time (ms) + random id; the cookie itself is HMAC-signed by @fastify/cookie. */
export function newSessionValue(now = Date.now(), validAfter = 0): string {
  return `${Math.max(now, validAfter + 1)}.${randomBytes(16).toString('hex')}`;
}

/**
 * Site sessions issued at or before this time (ms) are revoked: set only by the admin action "sign out all sessions".
 * A normal sign out revokes just the caller's session (M2: the password is shared by a jury).
 */
export const SESSIONS_VALID_AFTER = 'sessions_valid_after';

export function sessionsValidAfter(db: Db): number {
  return Number(getSetting(db, SESSIONS_VALID_AFTER) ?? 0);
}

export function sessionValid(value: string, now = Date.now(), validAfter = 0): boolean {
  const m = /^(\d{13})\.[0-9a-f]{32}$/.exec(value);
  if (!m) return false;
  const issued = Number(m[1]);
  return issued > validAfter && issued <= now + 60_000 && now - issued < SESSION_MAX_AGE_SEC * 1000;
}

/** The verified site session value of this request, or null. */
export function siteSessionValue(req: FastifyRequest, db: Db): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const res = req.unsignCookie(raw);
  if (!res.valid || res.value === null || !sessionValid(res.value, Date.now(), sessionsValidAfter(db))) return null;
  if (isSessionRevoked(db, res.value)) return null;
  return res.value;
}

export function isAuthenticated(req: FastifyRequest, db: Db): boolean {
  return siteSessionValue(req, db) !== null;
}

/** Stable, non-secret id of a site session for per-session counters (a hash, never the cookie value itself). */
export function sessionKey(value: string): string {
  return createHash('sha256').update(`session:${value}`, 'utf8').digest('hex').slice(0, 32);
}

/** Sign out of this one session: its value stays refused until the cookie would have expired. */
export function revokeSiteSession(db: Db, value: string, now = Date.now()): void {
  const issued = Number(value.split('.')[0]);
  revokeSession(db, value, issued + SESSION_MAX_AGE_SEC * 1000 + 60_000, now);
}

export function cookieSecure(env: Env, req: FastifyRequest): boolean {
  if (env.COOKIE_SECURE === 'true') return true;
  if (env.COOKIE_SECURE === 'false') return false;
  return req.protocol === 'https';
}

export function setSessionCookie(env: Env, db: Db, req: FastifyRequest, reply: FastifyReply): string {
  const value = newSessionValue(Date.now(), sessionsValidAfter(db));
  reply.setCookie(SESSION_COOKIE, value, {
    signed: true,
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(env, req),
    path: '/',
    maxAge: SESSION_MAX_AGE_SEC,
  });
  return value;
}

/**
 * Open site (SITE_PASSWORD_REQUIRED=false): a visitor without a session gets an anonymous one, also visible to the
 * current request, so creation limits and cancel tokens keep working per browser.
 */
export function openSiteSession(env: Env, db: Db, req: FastifyRequest, reply: FastifyReply): void {
  req.cookies[SESSION_COOKIE] = reply.signCookie(setSessionCookie(env, db, req, reply));
}

export function clearSessionCookie(env: Env, req: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: cookieSecure(env, req) });
}

// ---------- admin session (separate password, cookie, revocation key and limiter) ----------

export const ADMIN_COOKIE = 'ss_admin';
export const ADMIN_COOKIE_PATH = '/api/admin';
export const ADMIN_MAX_AGE_SEC = 12 * 3600;
/** Admin sessions issued at or before this time (ms) are revoked (admin logout, password change). */
export const ADMIN_SESSIONS_VALID_AFTER = 'admin_sessions_valid_after';
/** HMAC(SESSION_SECRET, ADMIN_PASSWORD) of the password the current admin sessions were issued under. */
export const ADMIN_PASSWORD_FP = 'admin_password_fp';

/**
 * Admin cookie value: `adm.<ms>.<32 hex>`. The prefix matters: @fastify/cookie signs only the value, so a signed
 * site value pasted into `ss_admin` would still verify; the two validators accept disjoint formats.
 */
export function newAdminSessionValue(now = Date.now(), validAfter = 0): string {
  return `adm.${Math.max(now, validAfter + 1)}.${randomBytes(16).toString('hex')}`;
}

export function adminSessionValid(value: string, now = Date.now(), validAfter = 0): boolean {
  const m = /^adm\.(\d{13})\.[0-9a-f]{32}$/.exec(value);
  if (!m) return false;
  const issued = Number(m[1]);
  return issued > validAfter && issued <= now + 60_000 && now - issued < ADMIN_MAX_AGE_SEC * 1000;
}

export function adminSessionsValidAfter(db: Db): number {
  return Number(getSetting(db, ADMIN_SESSIONS_VALID_AFTER) ?? 0);
}

export function isAdmin(req: FastifyRequest, db: Db): boolean {
  const raw = req.cookies[ADMIN_COOKIE];
  if (!raw) return false;
  const res = req.unsignCookie(raw);
  return res.valid && res.value !== null && adminSessionValid(res.value, Date.now(), adminSessionsValidAfter(db));
}

export function setAdminCookie(env: Env, db: Db, req: FastifyRequest, reply: FastifyReply): void {
  reply.setCookie(ADMIN_COOKIE, newAdminSessionValue(Date.now(), adminSessionsValidAfter(db)), {
    signed: true,
    httpOnly: true,
    sameSite: 'strict',
    secure: cookieSecure(env, req),
    path: ADMIN_COOKIE_PATH,
    maxAge: ADMIN_MAX_AGE_SEC,
  });
}

export function clearAdminCookie(env: Env, req: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(ADMIN_COOKIE, { path: ADMIN_COOKIE_PATH, httpOnly: true, sameSite: 'strict', secure: cookieSecure(env, req) });
}

export function adminPasswordFingerprint(env: Env): string {
  return createHmac('sha256', env.SESSION_SECRET).update(`admin:${env.ADMIN_PASSWORD}`, 'utf8').digest('hex');
}

/** At start: a changed ADMIN_PASSWORD revokes every admin session issued under the old one. */
export function revokeAdminSessionsOnPasswordChange(env: Env, db: Db, now = Date.now()): boolean {
  const fp = adminPasswordFingerprint(env);
  const stored = getSetting(db, ADMIN_PASSWORD_FP);
  if (stored === fp) return false;
  if (stored !== undefined) setSetting(db, ADMIN_SESSIONS_VALID_AFTER, String(now));
  setSetting(db, ADMIN_PASSWORD_FP, fp);
  return stored !== undefined;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Mutating routes need Content-Type: application/json and an Origin whose host equals the request Host. */
export function checkMutation(req: FastifyRequest): void {
  if (!MUTATING.has(req.method)) return;
  const origin = req.headers.origin;
  const host = req.headers.host;
  let originHost: string | null = null;
  try {
    originHost = origin ? new URL(origin).host : null;
  } catch {
    originHost = null;
  }
  if (!originHost || !host || originHost.toLowerCase() !== host.toLowerCase()) {
    throw new HttpError(403, 'bad_origin', 'Request refused: unknown origin.');
  }
  const ct = req.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(ct)) {
    throw new HttpError(415, 'unsupported_media_type', 'The request must be JSON.');
  }
}

/**
 * The host name of a raw Host header without its port (`[::1]:3000` -> `::1`), lower case; null when malformed.
 * Reads the header itself, never `req.hostname`, which honours X-Forwarded-Host behind the trusted proxy.
 */
export function hostName(header: string | undefined): string | null {
  if (!header) return null;
  const h = header.trim().toLowerCase();
  const m = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(h) ?? /^([a-z0-9.-]+)(?::\d{1,5})?$/.exec(h);
  return m ? m[1]! : null;
}

/** L5: only the configured host names (any port) are answered; anything else is refused before routing. */
export function checkHost(req: FastifyRequest, allowed: readonly string[]): void {
  const name = hostName(req.headers.host);
  if (!name || !allowed.includes(name)) throw new HttpError(421, 'bad_host', 'Unknown host.');
}
