import type { TAccessKind } from '../access/model';

export interface IIdentitySession {
  readonly id: string;
  readonly personId: string;
  readonly kind: Exclude<TAccessKind, 'delegated'>;
  readonly grantId?: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface IIdentitySessions {
  create(session: IIdentitySession, refreshHash: string): Promise<void>;
  /** Atomically rotates once; reusing any consumed hash revokes its whole session family. */
  rotate(refreshHash: string, replacementHash: string, now: number): Promise<IIdentitySession | null>;
  read(id: string): Promise<IIdentitySession | null>;
  list(personId: string): Promise<readonly IIdentitySession[]>;
  revoke(id: string, personId: string, now: number): Promise<boolean>;
}

export interface IOpenSession {
  readonly personId: string;
  readonly kind: Exclude<TAccessKind, 'delegated'>;
  /** A server-authorized immutable program consent, not a client-provided role selection. */
  readonly grantId?: string;
  readonly label: string;
}

export interface IIdentityTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly sessionExpiresAt: number;
  readonly sessionId: string;
}
