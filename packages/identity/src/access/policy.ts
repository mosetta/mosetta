import { IdentityError } from '../errors/identityError';
import type { IAccessIssue, IAccessPolicy, TAccessKind } from './model';

export const ACCESS_PASS_TYPE = 'mosetta-access+jwt';

/** Maximum lifetime for static program keys (100 years, used for "no expiration / until revoked"). */
export const STATIC_PROGRAM_MAX_TTL_SECONDS = 100 * 365 * 86400;

export const PROGRAM_KEY_TTL_PRESETS = {
  '30d': 30 * 86400,
  '90d': 90 * 86400,
  '1y': 365 * 86400,
  never: STATIC_PROGRAM_MAX_TTL_SECONDS,
} as const;

export type TProgramKeyExpiry = keyof typeof PROGRAM_KEY_TTL_PRESETS | 'oauth';

export function identityNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** Pure validity rules shared by issuance and local verification. */
export class AccessPassPolicy {
  readonly issuer: string;

  readonly audience: string;

  readonly ttlSeconds: number;

  readonly clockSkewSeconds: number;

  constructor(policy: IAccessPolicy) {
    this.issuer = policy.issuer;
    this.audience = policy.audience;
    this.ttlSeconds = policy.ttlSeconds ?? 600;
    this.clockSkewSeconds = policy.clockSkewSeconds ?? 0;
    let issuer: URL;
    try {
      issuer = new URL(policy.issuer);
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname);
    if (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && local)
      || !AccessPassPolicy.text(policy.issuer, 2048) || issuer.username || issuer.password || issuer.search || issuer.hash
      || !AccessPassPolicy.text(policy.audience, 512)
      || !Number.isSafeInteger(this.ttlSeconds) || this.ttlSeconds < 1
      || !Number.isSafeInteger(this.clockSkewSeconds) || this.clockSkewSeconds < 0 || this.clockSkewSeconds > 60) {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  static text(value: unknown, max = 200): value is string {
    // eslint-disable-next-line no-control-regex
    return typeof value === 'string' && !!value && value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
  }

  static kind(value: unknown): value is TAccessKind {
    return value === 'session' || value === 'program' || value === 'delegated';
  }

  static chain(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.length <= 8 && value.every((one) => AccessPassPolicy.text(one));
  }

  deadline(input: IAccessIssue, now: number): number {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IdentityError('INVALID_ISSUANCE');
    const parent = input.parent;
    if (input.via !== undefined && !AccessPassPolicy.chain(input.via)
      || parent !== undefined && (!parent || typeof parent !== 'object' || !AccessPassPolicy.chain(parent.via))) throw new IdentityError('INVALID_ISSUANCE');
    const via = [...parent?.via ?? [], ...input.via ?? []];
    if (!AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.sessionId)
      || !AccessPassPolicy.kind(input.kind) || !Number.isSafeInteger(now) || now < 0
      || !Number.isSafeInteger(input.sessionExpiresAt) || input.sessionExpiresAt <= now
      || !AccessPassPolicy.chain(via)
      || (input.staticPass !== undefined && (input.staticPass !== true || input.kind !== 'program'))
      || (input.kind === 'session' ? input.grantId !== undefined : !AccessPassPolicy.text(input.grantId))
      || (input.kind === 'delegated') !== (parent !== undefined)
      || (input.recipientAudience !== undefined && (input.kind !== 'delegated' || !AccessPassPolicy.text(input.recipientAudience, 512)))
      || (parent && (parent.personId !== input.personId || parent.sessionId !== input.sessionId
        || parent.issuer !== this.issuer || parent.audience !== this.audience
        || !Number.isSafeInteger(parent.expiresAt) || parent.expiresAt <= now))) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
    const maxTtl = input.staticPass ? STATIC_PROGRAM_MAX_TTL_SECONDS : this.ttlSeconds;
    return Math.min(now + maxTtl, input.sessionExpiresAt, parent?.expiresAt ?? Infinity);
  }
}
