import { IdentityError } from '../errors/identityError';
import { IdentityValidation } from '../validation';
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
    const issuerUrl = IdentityValidation.parseAllowedUrl(policy.issuer);
    if (!issuerUrl || !AccessPassPolicy.text(policy.audience, 512)
      || !IdentityValidation.isSafeIntInRange(this.ttlSeconds, 1)
      || !IdentityValidation.isSafeIntInRange(this.clockSkewSeconds, 0, 60)) {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  static now(): number {
    return Math.floor(Date.now() / 1000);
  }

  static text(value: unknown, max = 200): value is string {
    return IdentityValidation.isText(value, max);
  }

  static kind(value: unknown): value is TAccessKind {
    return value === 'session' || value === 'program' || value === 'delegated';
  }

  static chain(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.length <= 8 && value.every((one) => AccessPassPolicy.text(one));
  }

  private static validateIssueCore(input: IAccessIssue, now: number): void {
    const validStatic = input.staticPass === undefined || (input.staticPass === true && input.kind === 'program');
    const validGrant = input.kind === 'session' ? input.grantId === undefined : AccessPassPolicy.text(input.grantId);
    if (!AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.sessionId)
      || !AccessPassPolicy.kind(input.kind) || !IdentityValidation.isSafeIntInRange(now, 0)
      || !Number.isSafeInteger(input.sessionExpiresAt) || input.sessionExpiresAt <= now
      || !validStatic || !validGrant) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
  }

  private validateDelegation(input: IAccessIssue, now: number): void {
    const parent = input.parent;
    const validRecipient = input.recipientAudience === undefined
      || (input.kind === 'delegated' && AccessPassPolicy.text(input.recipientAudience, 512));
    if ((input.kind === 'delegated') !== (parent !== undefined) || !validRecipient) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
    if (!parent) return;
    if (parent.personId !== input.personId || parent.sessionId !== input.sessionId
      || parent.issuer !== this.issuer || parent.audience !== this.audience
      || !Number.isSafeInteger(parent.expiresAt) || parent.expiresAt <= now) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
  }

  deadline(input: IAccessIssue, now: number): number {
    if (!IdentityValidation.isPlainObject(input)) throw new IdentityError('INVALID_ISSUANCE');
    const parent = input.parent;
    if (input.via !== undefined && !AccessPassPolicy.chain(input.via)) throw new IdentityError('INVALID_ISSUANCE');
    if (parent !== undefined && (!IdentityValidation.isPlainObject(parent) || !AccessPassPolicy.chain(parent.via))) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
    if (!AccessPassPolicy.chain([...parent?.via ?? [], ...input.via ?? []])) throw new IdentityError('INVALID_ISSUANCE');
    AccessPassPolicy.validateIssueCore(input, now);
    this.validateDelegation(input, now);
    const maxTtl = input.staticPass ? STATIC_PROGRAM_MAX_TTL_SECONDS : this.ttlSeconds;
    return Math.min(now + maxTtl, input.sessionExpiresAt, parent?.expiresAt ?? Infinity);
  }
}

/** @deprecated Use AccessPassPolicy.now() instead. */
export function identityNow(): number {
  return AccessPassPolicy.now();
}
