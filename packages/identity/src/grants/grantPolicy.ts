import { AccessPassPolicy } from '../access/policy';
import { IdentityValidation } from '../validation';
import { GrantCeilings } from './ceilings';
import type { IIdentityGrant } from './model';

const GRANT_KEYS = ['id', 'personId', 'sessionId', 'kind', 'audience', 'ceiling', 'issuedAt', 'expiresAt', 'revokedAt', 'parentId', 'parentTokenId'] as const;

/** Structural validation is independent of the current catalogue; stale names never widen a grant. */
export class IdentityGrantPolicy {
  private static hasValidIdentity(raw: Record<string, unknown>): boolean {
    return IdentityValidation.hasOnlyKeys(raw, GRANT_KEYS)
      && AccessPassPolicy.text(raw.id) && AccessPassPolicy.text(raw.personId)
      && AccessPassPolicy.text(raw.sessionId) && AccessPassPolicy.text(raw.audience, 512)
      && (raw.kind === 'program' || raw.kind === 'delegated');
  }

  private static hasValidTimingAndLinks(raw: Record<string, unknown>): boolean {
    if (!IdentityValidation.isSafeIntInRange(raw.issuedAt, 0)) return false;
    if (!Number.isSafeInteger(raw.expiresAt) || (raw.expiresAt as number) <= raw.issuedAt) return false;
    if (raw.revokedAt !== null && (!Number.isSafeInteger(raw.revokedAt) || (raw.revokedAt as number) < raw.issuedAt)) return false;
    if (raw.parentId !== undefined && !AccessPassPolicy.text(raw.parentId)) return false;
    return raw.kind === 'delegated'
      ? AccessPassPolicy.text(raw.parentTokenId)
      : raw.parentTokenId === undefined && raw.parentId === undefined;
  }

  static copy(value: unknown): IIdentityGrant | null {
    if (!IdentityValidation.isPlainObject(value)) return null;
    if (!IdentityGrantPolicy.hasValidIdentity(value) || !IdentityGrantPolicy.hasValidTimingAndLinks(value)) return null;
    const ceiling = GrantCeilings.parse(value.ceiling);
    if (!ceiling) return null;
    return {
      id: value.id as string, personId: value.personId as string, sessionId: value.sessionId as string,
      audience: value.audience as string, kind: value.kind as IIdentityGrant['kind'],
      issuedAt: value.issuedAt as number, expiresAt: value.expiresAt as number,
      revokedAt: value.revokedAt as number | null, ceiling,
      ...(value.parentId ? { parentId: value.parentId as string } : {}),
      ...(value.parentTokenId ? { parentTokenId: value.parentTokenId as string } : {}),
    };
  }
}
