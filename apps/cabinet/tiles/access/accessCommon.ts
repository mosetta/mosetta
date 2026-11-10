// What the access server module (`access.server.ts`) and the cabinet's pages share: a person's
// access from programs — their tokens, and the CLI's sign-in they approve — as actions of the
// cabinet's own code over the registry, which is this project's database.
import { ServerActionToken } from '@mosetta/server-action/core';

/** a token as the person sees it listed: what it is called, when it ends, when it was last used — never the token */
export interface IToken {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
}

export interface ITokens {
  readonly tokens: readonly IToken[];
}

/** a new token: the token itself — in this answer only — and the list with it */
export interface IMadeToken extends ITokens {
  readonly token: string;
  readonly record: IToken;
}

export interface ICreateTokenInput {
  readonly label: string;
  /** how long it lives, in days (default 90, at most 365) */
  readonly days?: number;
}

export type TRevoked
  = | { readonly ok: true; readonly revoked: string; readonly tokens: readonly IToken[] }
  | { readonly ok: false; readonly code: 'NO_SUCH_TOKEN' };

/** what a sign-in code asks for — or that nothing waits under it */
export type TSignInAsked
  = | { readonly ok: true; readonly userCode: string; readonly label: string; readonly expiresAt: string; readonly approved: boolean }
  | { readonly ok: false; readonly code: 'SIGN_IN_GONE' };

export type TApproved
  = | { readonly ok: true }
  | { readonly ok: false; readonly code: 'SIGN_IN_GONE' };

const MODULE = 'access';

export const listTokensToken = new ServerActionToken<{}, ITokens>({ actionName: 'listTokens', serverModuleName: MODULE });
export const createTokenToken = new ServerActionToken<ICreateTokenInput, IMadeToken>({ actionName: 'createToken', serverModuleName: MODULE });
export const revokeTokenToken = new ServerActionToken<{ id: string }, TRevoked>({ actionName: 'revokeToken', serverModuleName: MODULE });
export const signInAskedToken = new ServerActionToken<{ code: string }, TSignInAsked>({ actionName: 'signInAsked', serverModuleName: MODULE });
export const approveSignInToken = new ServerActionToken<{ code: string }, TApproved>({ actionName: 'approveSignIn', serverModuleName: MODULE });
