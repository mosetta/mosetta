import { GrantCeilings } from '../grants/ceilings';
import type { IIdentityCode } from '../codes/model';
import type { IIdentityGrant } from '../grants/model';
import type { IIdentitySession } from './model';

/** Validation of private consumed-code metadata; this is never an HTTP authorization input. */
export class ProgramFamilyApproval {
  static matches(session: IIdentitySession, grant: IIdentityGrant, code: IIdentityCode, now: number): boolean {
    const ceiling = GrantCeilings.parse(code?.ceiling);
    return !!code && code.mode === 'program' && /^[a-f0-9]{64}$/.test(code.hash) && !!ceiling?.length
      && Number.isSafeInteger(code.createdAt) && Number.isSafeInteger(code.expiresAt) && code.createdAt >= 0
      && code.createdAt <= now && code.expiresAt > now && code.expiresAt > code.createdAt && code.expiresAt <= code.createdAt + 600
      && Number.isSafeInteger(now) && now >= session.createdAt && now < session.expiresAt
      && session.kind === 'program' && session.personId === code.personId && session.clientId === code.clientId && session.label === code.label
      && session.revokedAt === null && grant.kind === 'program' && grant.id === 'approval_' + code.hash && grant.id === session.grantId && grant.sessionId === session.id
      && grant.personId === session.personId && grant.issuedAt === session.createdAt && grant.expiresAt === session.expiresAt
      && grant.revokedAt === null && JSON.stringify(grant.ceiling) === JSON.stringify(ceiling);
  }
}
