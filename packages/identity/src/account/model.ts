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
export interface IIdentityAccountFamilies {
  readonly items: readonly IIdentityAccountFamily[];
  readonly next: IIdentityAccountCursor | null;
  /** Optional map of projectId -> human-readable project name (subdomain). */
  readonly projectNames?: Readonly<Record<string, string>>;
}

/** Root-only records: the actor proof comes from the verified original interactive credential. */
export interface IIdentityAccountRecords {
  list(actor: IAccessProof, before?: IIdentityAccountCursor): Promise<IIdentityAccountFamilies>;
  read?(actor: IAccessProof, id: string): Promise<IIdentityAccountFamily | null>;
  revoke(actor: IAccessProof, id: string): Promise<boolean>;
  dismiss?(actor: IAccessProof, id: string): Promise<boolean>;
  dismissEnded?(actor: IAccessProof, kind: 'session' | 'program'): Promise<number>;
  updateProgramCeiling?(actor: IAccessProof, id: string, ceiling: readonly IProjectAllowance[]): Promise<boolean>;
}
