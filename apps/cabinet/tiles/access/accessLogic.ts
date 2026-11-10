// A PERSON'S ACCESS FROM PROGRAMS over the registry's port — the words the actions say, apart from
// the database they say them to, so a test speaks them to a registry in memory.
import { issueToken, labelOf, USER_CODE_RE } from '@mosetta/tenancy';
import type { IAccessRegistry, IAccessToken, IUserRef } from '@mosetta/tenancy';
import type { IMadeToken, IToken, ITokens, TApproved, TRevoked, TSignInAsked } from './accessCommon';

/** a token as the person sees it listed — never the token itself */
export const listed = (token: IAccessToken): IToken => ({
  id: token.id, label: token.label, createdAt: token.createdAt, expiresAt: token.expiresAt, lastUsedAt: token.lastUsedAt,
});

export async function tokensOf(access: IAccessRegistry, person: IUserRef): Promise<ITokens> {
  return { tokens: (await access.tokensOf(person)).map(listed) };
}

/** a new token: shown in this answer only; the registry keeps its hash */
export async function makeToken(access: IAccessRegistry, person: IUserRef, label: unknown, days: number | undefined, now = new Date()): Promise<IMadeToken> {
  const { token, record } = await issueToken(access, person, labelOf(label, 'Access token'), now, days);
  return { token, record: listed(record), ...(await tokensOf(access, person)) };
}

export async function revokeToken(access: IAccessRegistry, person: IUserRef, id: string): Promise<TRevoked> {
  if (!(await access.revokeToken(person, id))) return { ok: false, code: 'NO_SUCH_TOKEN' };
  return { ok: true, revoked: id, ...(await tokensOf(access, person)) };
}

/** what waits under a sign-in code — for the person to see before they allow it */
export async function signInAsked(access: IAccessRegistry, code: string, now = new Date()): Promise<TSignInAsked> {
  if (!USER_CODE_RE.test(code)) return { ok: false, code: 'SIGN_IN_GONE' };
  const asked = await access.signInRequest(code, now.toISOString());
  if (!asked) return { ok: false, code: 'SIGN_IN_GONE' };
  return { ok: true, userCode: asked.userCode, label: asked.label, expiresAt: asked.expiresAt, approved: asked.approvedBy !== null };
}

/** the sign-in approved as the person's: the CLI, polling, then gets its token */
export async function approveSignIn(access: IAccessRegistry, person: IUserRef, code: string, now = new Date()): Promise<TApproved> {
  if (!USER_CODE_RE.test(code) || !(await access.approveSignInRequest(code, person, now.toISOString()))) return { ok: false, code: 'SIGN_IN_GONE' };
  return { ok: true };
}
