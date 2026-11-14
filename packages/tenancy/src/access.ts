// ACCESS FROM A PROGRAM — how a person acts on the platform without a browser: the CLI, CI, an
// LLM. Two records, both the person's:
//
// - an ACCESS TOKEN: shown to the person once, kept only as its SHA-256 (`hash`) — a database that
//   leaks gives nobody a token. It lives until it expires or its owner revokes it.
// - a SIGN-IN REQUEST of the CLI (a device flow): the CLI asks for one and gets a short code for the
//   person and a poll secret for itself (kept hashed, like a token). The person opens the code in
//   the browser, signed in, and approves it; the CLI, polling with its secret, then gets a token —
//   made at that moment, so a token in the clear is never stored, not even for a second.
//
// THE PORT, like the project registry's: domain operations, atomic inside the adapter. Times are
// ISO 8601 text (UTC), compared as text.
import type { IPerson, IUserRef } from './model';

export interface IAccessToken {
  readonly id: string;
  /** whose it is, as they are called now */
  readonly user: IPerson;
  /** what the person called it — `CLI on studio-mac`, `CI of acme/site` */
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** the last time it was presented (kept coarse by the caller), null — never */
  readonly lastUsedAt: string | null;
  /** what it opens, when not all its person may: `palette:<brand>` — that palette's code through the API alone */
  readonly scope?: string;
}

export interface ICreateTokenInput {
  readonly user: IPerson;
  readonly label: string;
  /** SHA-256 of the token, hex */
  readonly hash: string;
  readonly expiresAt: string;
  /** what it opens, when not all its person may — absent: all of it */
  readonly scope?: string;
}

export interface ISignInRequest {
  /** the code the person sees and approves (`BCDF-GHJK`) */
  readonly userCode: string;
  /** what the CLI says it is — `CLI on studio-mac` */
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** who approved it, null — nobody yet */
  readonly approvedBy: IPerson | null;
}

export interface ICreateSignInInput {
  readonly userCode: string;
  /** SHA-256 of the CLI's poll secret, hex */
  readonly pollHash: string;
  readonly label: string;
  readonly expiresAt: string;
}

/** what a poll finds: still waiting, approved (and gone — a request is taken once), or nothing */
export type TSignInTake
  = | { readonly status: 'pending' }
  | { readonly status: 'approved'; readonly user: IPerson; readonly label: string }
  | { readonly status: 'unknown' };

export interface IAccessRegistry {
  createToken(input: ICreateTokenInput): Promise<IAccessToken>;
  /** the person's tokens, newest first — expired ones too, until revoked */
  tokensOf(user: IUserRef): Promise<IAccessToken[]>;
  /** the token with this hash, expired or not — the caller decides; null — none */
  tokenByHash(hash: string): Promise<IAccessToken | null>;
  /** marks the token used at `at` */
  touchToken(id: string, at: string): Promise<void>;
  /** gone for good; false — no such token of this person */
  revokeToken(user: IUserRef, id: string): Promise<boolean>;

  /** false — the code is taken (the caller draws another) */
  createSignInRequest(input: ICreateSignInInput): Promise<boolean>;
  /** a request still open at `now` (to show the person what they approve), or null */
  signInRequest(userCode: string, now: string): Promise<ISignInRequest | null>;
  /** ATOMIC: an open, unapproved request becomes the person's; false — none such at `now` */
  approveSignInRequest(userCode: string, user: IPerson, now: string): Promise<boolean>;
  /**
   * ATOMIC: the request polled with this secret. An approved one is taken — removed as it is
   * answered, so a second poll finds nothing; an expired one is removed and reads as unknown.
   */
  takeSignInRequest(pollHash: string, now: string): Promise<TSignInTake>;
}
