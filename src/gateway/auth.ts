/**
 * gateway/auth.ts — shared-secret comparison for the local gateway.
 *
 * The token is compared in constant time so a wrong value cannot be
 * discovered one byte at a time from response timing. Nothing in this module
 * logs the token, and callers must not either.
 */

import { timingSafeEqual } from 'node:crypto';

/** Constant-time equality for a presented secret and the expected secret. */
export function tokensMatch(presented: string | undefined | null, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** First value of a possibly repeated request header. */
export function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/** Extract the presented gateway secret from Authorization or x-api-key. */
export function presentedToken(headers: {
  authorization?: string | string[];
  'x-api-key'?: string | string[];
}): string {
  const authorization = headerValue(headers.authorization);
  const bearer = authorization.replace(/^Bearer\s+/i, '').trim();
  return bearer || headerValue(headers['x-api-key']).trim();
}
