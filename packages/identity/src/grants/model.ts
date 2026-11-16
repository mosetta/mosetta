import type { IProjectAllowance } from '../authorization/policy';

/** An immutable consent ceiling. Revocation is the only permitted update. */
export interface IIdentityGrant {
  readonly id: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly kind: 'program' | 'delegated';
  readonly audience: string;
  readonly ceiling: readonly IProjectAllowance[];
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly parentId?: string;
  readonly parentTokenId?: string;
}

export interface IIdentityGrants {
  grant(id: string): Promise<IIdentityGrant | null>;
  /** Creates only delegated grants; the root program grant is atomic with session creation. */
  createGrant(grant: IIdentityGrant): Promise<void>;
  revokeGrant(id: string, personId: string, now: number): Promise<boolean>;
}

/** Produced by the trusted consent policy after expanding the selected projects and templates. */
export interface IProgramConsent {
  readonly id: string;
  readonly ceiling: readonly IProjectAllowance[];
}
