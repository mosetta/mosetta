import { IdentityError } from './errors/identityError';

/** Bounded tolerance for cross-isolate clock skew (e.g. Cloudflare Workers Date.now() jitter). */
export const MAX_CLOCK_SKEW_MS = 5_000;

export interface IBoundedStamp {
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * Validates and normalizes a remotely stamped [checkedAtMs, expiresAtMs] window against local `now`.
 * Small forward skew (<= maxSkewMs) is shifted back to `now` so cache hits work without extending TTL;
 * larger forward skew fails closed with IDENTITY_UNAVAILABLE.
 */
export function normalizeRemoteStamp(checkedAtMs: unknown, expiresAtMs: unknown, now: number, maxSkewMs = MAX_CLOCK_SKEW_MS): IBoundedStamp {
  if (!Number.isSafeInteger(checkedAtMs) || (checkedAtMs as number) < 0 || (checkedAtMs as number) > now + maxSkewMs
    || !Number.isSafeInteger(expiresAtMs) || (expiresAtMs as number) < (checkedAtMs as number)) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const checked = checkedAtMs as number;
  const expires = expiresAtMs as number;
  const skew = Math.max(0, checked - now);
  return { checkedAtMs: checked - skew, expiresAtMs: expires - skew };
}
