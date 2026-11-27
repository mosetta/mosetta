import type { IProjectAllowance } from '../authorization/policy';

export type TIdentityCodeMode = 'browser' | 'program';

export interface IIdentityCodeBinding {
  readonly mode: TIdentityCodeMode;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
}

/** Trusted authorization context, created after interactive authentication and consent. */
export interface IIdentityCodeInput extends IIdentityCodeBinding {
  readonly personId: string;
  readonly sessionId: string;
  readonly label: string;
  readonly ceiling: readonly IProjectAllowance[] | null;
  /** Optional server-authorized lifetime for static program keys (capped at STATIC_PROGRAM_MAX_TTL_SECONDS). */
  readonly programTtlSeconds?: number;
  /** When true, exchange issues a static non-rotating program pass whose exp matches sessionExpiresAt. */
  readonly staticPass?: boolean;
}

export interface IIdentityCode extends IIdentityCodeInput {
  readonly hash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface IIdentityCodes {
  create(code: IIdentityCode): Promise<void>;
  /** Private non-consuming binding check for a Root device completion callback. */
  inspect(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null>;
  /** One atomic consumption, conditional on every client/redirect/PKCE/mode binding. */
  consume(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null>;
}
