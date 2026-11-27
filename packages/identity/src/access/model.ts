/** All access passes use one format; the kind records whose consent permits the session. */
export type TAccessKind = 'session' | 'program' | 'delegated';

export interface IAccessProof {
  readonly issuer: string;
  readonly audience: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly tokenId: string;
  readonly kind: TAccessKind;
  /** Immutable server-side grant record; current roles are deliberately absent from the JWT. */
  readonly grantId?: string;
  readonly parentTokenId?: string;
  readonly via: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
  /** True for non-rotating static program keys (e.g. CI/CD tokens); revocation still applies immediately via Root. */
  readonly staticPass?: boolean;
}

export interface IAccessIssue {
  readonly personId: string;
  readonly sessionId: string;
  readonly kind: TAccessKind;
  readonly grantId?: string;
  /** Absolute family deadline; a refresh does not start a new session. */
  readonly sessionExpiresAt: number;
  /** Already verified by the issuer's caller; delegation preserves its subject and deadline. */
  readonly parent?: IAccessProof;
  /** Only a delegated pass may target a recipient outside the installation audience. */
  readonly recipientAudience?: string;
  readonly via?: readonly string[];
  /** Only for program keys issued via Root account UI; allows access pass lifetime up to sessionExpiresAt. */
  readonly staticPass?: boolean;
}

export interface IAccessPolicy {
  readonly issuer: string;
  readonly audience: string;
  readonly ttlSeconds?: number;
  readonly clockSkewSeconds?: number;
}

export interface IPublicAccessKey {
  readonly kid: string;
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly x: string;
  readonly y: string;
  readonly alg: 'ES256';
  readonly use: 'sig';
}

/** Verification resolves only a configured issuer's keys, never a URL named by a token. */
export interface IAccessVerificationKeys {
  resolve(kid: string): Promise<CryptoKey>;
}

export type TIdentityClock = () => number;
