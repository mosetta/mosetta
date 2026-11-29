import { GrantCeilings } from '../grants/ceilings';
import { IdentitySecrets } from '../secrets/identitySecrets';
import type { IIdentityCode } from '../codes/model';
import type { IIdentityGrant } from '../grants/model';
import type { IIdentitySession } from './model';
import type { IProjectAllowance } from '../authorization/policy';

/** Validation of private consumed-code metadata; this is never an HTTP authorization input. */
export class ProgramFamilyApproval {
  private static matchesCodeWindow(code: IIdentityCode, now: number): boolean {
    return !!code && code.mode === 'program' && IdentitySecrets.isHash(code.hash)
      && Number.isSafeInteger(code.createdAt) && Number.isSafeInteger(code.expiresAt) && code.createdAt >= 0
      && code.createdAt <= now && code.expiresAt > now && code.expiresAt > code.createdAt && code.expiresAt <= code.createdAt + 600;
  }

  private static matchesSession(session: IIdentitySession, code: IIdentityCode, now: number): boolean {
    return Number.isSafeInteger(now) && now >= session.createdAt && now < session.expiresAt
      && session.kind === 'program' && session.personId === code.personId
      && session.clientId === code.clientId && session.label === code.label && session.revokedAt === null;
  }

  private static matchesGrant(
    grant: IIdentityGrant,
    session: IIdentitySession,
    expected: { readonly hash: string; readonly ceiling: readonly IProjectAllowance[] },
  ): boolean {
    return grant.kind === 'program' && grant.id === 'approval_' + expected.hash && grant.id === session.grantId
      && grant.sessionId === session.id && grant.personId === session.personId
      && grant.issuedAt === session.createdAt && grant.expiresAt === session.expiresAt
      && grant.revokedAt === null && JSON.stringify(grant.ceiling) === JSON.stringify(expected.ceiling);
  }

  static matches(
    ...args: [session: IIdentitySession, grant: IIdentityGrant, code: IIdentityCode, now: number]
  ): boolean {
    const [session, grant, code, now] = args;
    const ceiling = GrantCeilings.parse(code?.ceiling);
    if (!ceiling?.length) return false;
    return ProgramFamilyApproval.matchesCodeWindow(code, now)
      && ProgramFamilyApproval.matchesSession(session, code, now)
      && ProgramFamilyApproval.matchesGrant(grant, session, { hash: code.hash, ceiling });
  }
}
