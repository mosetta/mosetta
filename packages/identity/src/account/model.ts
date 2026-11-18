import type { IAccessProof } from '../access/model';
import type { IProjectAllowance } from '../authorization/policy';

export interface IIdentityAccountFamily {
  readonly id: string;
  readonly kind: 'session' | 'program';
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly clientId: string | null;
  readonly grantId: string | null;
  readonly ceiling: readonly IProjectAllowance[] | null;
  readonly lastVerifiedAtMs: number | null;
  readonly lastVerifiedKind: 'session' | 'program' | 'delegated' | null;
}
export interface IIdentityAccountCursor { readonly createdAt: number; readonly id: string }
export interface IIdentityAccountFamilies { readonly items: readonly IIdentityAccountFamily[]; readonly next: IIdentityAccountCursor | null }

/** Root-only records: the actor proof comes from the verified original interactive credential. */
export interface IIdentityAccountRecords {
  list(actor: IAccessProof, before?: IIdentityAccountCursor): Promise<IIdentityAccountFamilies>;
  revoke(actor: IAccessProof, id: string): Promise<boolean>;
}
