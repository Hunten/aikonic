/** Response hardening: no framing, same-origin resources only, HSTS when served over https (tunnel). */
export function securityHeaders(https: boolean): Record<string, string> {
  const h: Record<string, string> = {
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; " +
      "frame-ancestors 'none'",
  };
  if (https) h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}
