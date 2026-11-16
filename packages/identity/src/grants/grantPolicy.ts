import { AccessPassPolicy } from '../access/policy';
import { GrantCeilings } from './ceilings';
import type { IIdentityGrant } from './model';

/** Structural validation is independent of the current catalogue; stale names never widen a grant. */
export class IdentityGrantPolicy {
  static copy(value: unknown): IIdentityGrant | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (Object.keys(raw).some((key) => !['id', 'personId', 'sessionId', 'kind', 'audience', 'ceiling', 'issuedAt', 'expiresAt', 'revokedAt', 'parentId', 'parentTokenId'].includes(key))
      || !AccessPassPolicy.text(raw.id) || !AccessPassPolicy.text(raw.personId) || !AccessPassPolicy.text(raw.sessionId)
      || !AccessPassPolicy.text(raw.audience, 512) || raw.kind !== 'program' && raw.kind !== 'delegated'
      || !Number.isSafeInteger(raw.issuedAt) || (raw.issuedAt as number) < 0
      || !Number.isSafeInteger(raw.expiresAt) || (raw.expiresAt as number) <= (raw.issuedAt as number)
      || raw.revokedAt !== null && (!Number.isSafeInteger(raw.revokedAt) || (raw.revokedAt as number) < (raw.issuedAt as number))
      || raw.parentId !== undefined && !AccessPassPolicy.text(raw.parentId)
      || (raw.kind === 'delegated' ? !AccessPassPolicy.text(raw.parentTokenId) : raw.parentTokenId !== undefined || raw.parentId !== undefined)) return null;
    const ceiling = GrantCeilings.parse(raw.ceiling);
    return ceiling ? { id: raw.id, personId: raw.personId, sessionId: raw.sessionId, audience: raw.audience, kind: raw.kind,
      issuedAt: raw.issuedAt as number, expiresAt: raw.expiresAt as number, revokedAt: raw.revokedAt as number | null, ceiling,
      ...(raw.parentId ? { parentId: raw.parentId } : {}), ...(raw.parentTokenId ? { parentTokenId: raw.parentTokenId as string } : {}) } : null;
  }
}
