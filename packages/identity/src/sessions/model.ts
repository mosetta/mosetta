import type { TAccessKind } from '../access/model';
import type { IIdentityGrant, IProgramConsent } from '../grants/model';
import type { IIdentityCode } from '../codes/model';

export interface IIdentitySession {
  readonly id: string;
  readonly personId: string;
  readonly kind: Exclude<TAccessKind, 'delegated'>;
  readonly grantId?: string;
  readonly clientId?: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface IIdentitySessions {
  create(session: IIdentitySession, refreshHash: string, grant: IIdentityGrant | null): Promise<void>;
  /** Private consumed-approval path: final parent/deadline check and all three inserts are atomic. */
  createProgram?(session: IIdentitySession, refreshHash: string, grant: IIdentityGrant, approval: IIdentityCode, now: number): Promise<void>;
  /** Adds an independent refresh branch to an active interactive family after trusted code exchange. */
  branch(sessionId: string, personId: string, refreshHash: string, now: number): Promise<IIdentitySession | null>;
  /** Atomically rotates once; reusing any consumed hash revokes its whole session family. */
  rotate(refreshHash: string, replacementHash: string, now: number): Promise<IIdentitySession | null>;
  read(id: string): Promise<IIdentitySession | null>;
  /** One fresh storage snapshot; missing or malformed grants remain invalid, never omitted by policy. */
  readFamily?(sessionId: string, leafGrantId?: string): Promise<{
    readonly session: IIdentitySession | null;
    readonly grants: readonly (IIdentityGrant | null)[];
  }>;
  /** Identifies a refresh family, including consumed fingerprints, before public client binding checks. */
  readRefresh(refreshHash: string): Promise<IIdentitySession | null>;
  list(personId: string): Promise<readonly IIdentitySession[]>;
  revoke(id: string, personId: string, now: number): Promise<boolean>;
}

export interface IOpenSession {
  readonly personId: string;
  readonly kind: Exclude<TAccessKind, 'delegated'>;
  /** A server-authorized frozen consent, committed atomically with the program session. */
  readonly grant?: IProgramConsent;
  readonly label: string;
  /** Public OAuth program client; interactive families never have this binding. */
  readonly clientId?: string;
  /** Optional server-only lifetime override (sessions capped at 365 days; static program keys up to STATIC_PROGRAM_MAX_TTL_SECONDS). */
  readonly ttlSeconds?: number;
  /** Only for Root-issued static program keys; accessToken exp matches sessionExpiresAt. */
  readonly staticPass?: boolean;
}

export interface IIdentityTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly sessionExpiresAt: number;
  readonly sessionId: string;
  readonly staticPass?: boolean;
}
