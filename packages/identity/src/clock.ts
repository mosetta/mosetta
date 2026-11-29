import { IdentityError } from './errors/identityError';
import type { IIdentityProfile } from './server/identityService';

/** Bounded tolerance for cross-isolate clock skew (e.g. Cloudflare Workers Date.now() jitter). */
export const MAX_CLOCK_SKEW_MS = 5_000;

export interface IBoundedStamp {
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

export interface IRemoteStampInput {
  readonly checkedAtMs: unknown;
  readonly expiresAtMs: unknown;
  readonly now: number;
  readonly maxSkewMs?: number;
}

export interface IProfileStampCheck {
  readonly stamp: IBoundedStamp | null;
  readonly cacheable: boolean;
}

const STAMP_FIELDS = ['cacheable', 'checkedAtMs', 'expiresAtMs'] as const;

/** Validates and normalizes remotely stamped windows against local wall-clock time. */
export class IdentityClock {
  static normalizeRemoteStamp(input: IRemoteStampInput): IBoundedStamp {
    const maxSkewMs = input.maxSkewMs ?? MAX_CLOCK_SKEW_MS;
    if (!Number.isSafeInteger(input.checkedAtMs) || (input.checkedAtMs as number) < 0 || (input.checkedAtMs as number) > input.now + maxSkewMs
      || !Number.isSafeInteger(input.expiresAtMs) || (input.expiresAtMs as number) < (input.checkedAtMs as number)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const checked = input.checkedAtMs as number;
    const expires = input.expiresAtMs as number;
    const skew = Math.max(0, checked - input.now);
    return { checkedAtMs: checked - skew, expiresAtMs: expires - skew };
  }

  static readProfileStamp(value: IIdentityProfile, checked: number): IProfileStampCheck {
    const provided = STAMP_FIELDS.filter((field) => field in value).length;
    if (provided === 0) return { stamp: null, cacheable: false };
    if (provided !== STAMP_FIELDS.length || !STAMP_FIELDS.every((field) => Object.hasOwn(value, field))
      || typeof value.cacheable !== 'boolean') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const stamp = IdentityClock.normalizeRemoteStamp({ checkedAtMs: value.checkedAtMs, expiresAtMs: value.expiresAtMs, now: checked });
    if (value.cacheable && stamp.expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { stamp, cacheable: value.cacheable };
  }
}
