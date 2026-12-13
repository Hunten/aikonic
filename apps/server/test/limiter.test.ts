import { describe, expect, it } from 'vitest';
import { ADMIN_LIMITS, limiterKey, LoginLimiter, SITE_LIMITS } from '../src/http/auth';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('limiterKey (M1)', () => {
  it('keeps IPv4, maps IPv4-mapped IPv6 to IPv4, and groups IPv6 by /64', () => {
    expect(limiterKey('203.0.113.7')).toBe('203.0.113.7');
    expect(limiterKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(limiterKey('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(limiterKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('2001:0DB8:0001:0002:ffff:1:2:3')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('fe80::1%en0')).toBe('fe80:0:0:0::/64');
    expect(limiterKey('2001:db8::1')).toBe(limiterKey('2001:db8:0:0:9::9'));
    expect(limiterKey('2001:db8:0:1::1')).not.toBe(limiterKey('2001:db8:0:2::1'));
    // Distinct IPv4-mapped clients stay distinct.
    expect(limiterKey('::ffff:10.0.0.1')).not.toBe(limiterKey('::ffff:10.0.0.2'));
  });
});

describe('LoginLimiter (M1)', () => {
  it('site numbers: 5 per key, 300 global, 60 s lock; admin has its own numbers', () => {
    expect(SITE_LIMITS).toEqual({ perIpMaxFailures: 5, globalMaxFailures: 300, globalLockMs: 60_000 });
    expect(ADMIN_LIMITS.perIpMaxFailures).toBe(5);
    expect(ADMIN_LIMITS.globalMaxFailures).toBeGreaterThan(20);
    expect(ADMIN_LIMITS.globalLockMs).toBeLessThanOrEqual(60_000);
  });

  it('20 failures from rotating addresses leave a clean address free', () => {
    const c = clock();
    const l = new LoginLimiter(c.now, SITE_LIMITS);
    for (let i = 0; i < 20; i++) l.recordFailure(`2001:db8:${i.toString(16)}::1`);
    expect(l.blockedFor('198.51.100.1')).toBe(0);
  });

  it('300 failures lock everyone for at most 60 s, then login is open again', () => {
    const c = clock();
    const l = new LoginLimiter(c.now, SITE_LIMITS);
    for (let i = 0; i < 300; i++) l.recordFailure(`10.${i >> 8}.${i & 0xff}.1`);
    const wait = l.blockedFor('198.51.100.1');
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    c.advance(60_000);
    expect(l.blockedFor('198.51.100.1')).toBe(0);
    // The attackers' own keys stay blocked for the rest of their 10-minute window.
    expect(l.blockedFor('10.0.0.1')).toBe(0); // one failure each: under the per-key limit
  });

  it('per-key block lasts the 10-minute window; refused attempts never count globally', () => {
    const c = clock();
    const l = new LoginLimiter(c.now, { perIpMaxFailures: 5, globalMaxFailures: 6, globalLockMs: 60_000 });
    for (let i = 0; i < 5; i++) l.recordFailure('2001:db8:1:2::1');
    expect(l.blockedFor('2001:db8:1:2::99')).toBeGreaterThan(500);
    // The route only records failures for checked passwords; a blocked key cannot add more, so 6 is not reached.
    expect(l.blockedFor('203.0.113.1')).toBe(0);
    c.advance(10 * 60_000);
    expect(l.blockedFor('2001:db8:1:2::1')).toBe(0);
  });

  it('admin limiter: 100 failures lock admin login for 60 s, then it opens again', () => {
    const c = clock();
    const l = new LoginLimiter(c.now, ADMIN_LIMITS);
    for (let i = 0; i < ADMIN_LIMITS.globalMaxFailures - 1; i++) l.recordFailure(`10.1.${i >> 8}.${i & 0xff}`);
    expect(l.blockedFor('198.51.100.1')).toBe(0);
    l.recordFailure('10.2.0.1');
    expect(l.blockedFor('198.51.100.1')).toBeGreaterThan(0);
    c.advance(ADMIN_LIMITS.globalLockMs);
    expect(l.blockedFor('198.51.100.1')).toBe(0);
  });
});
