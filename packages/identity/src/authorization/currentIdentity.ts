import { IdentityError } from '../errors/identityError';
import { IdentityGrantPolicy } from '../grants/grantPolicy';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrant, IIdentityGrants } from '../grants/model';
import type { IIdentitySession, IIdentitySessions } from '../sessions/model';

type TFamilySnapshot = Awaited<ReturnType<NonNullable<IIdentitySessions['readFamily']>>>;

export interface ICurrentIdentity {
  readonly session: IIdentitySession;
  readonly grants: readonly IIdentityGrant[];
  readonly checkedAtMs: number;
}

/** Checks the original family and every grant without needing a project or content permission. */
export class CurrentIdentity {
  constructor(
    private readonly sessions: IIdentitySessions,
    private readonly grants: IIdentityGrants,
    private readonly now: () => number = Date.now,
  ) {}

  private async session(proof: IAccessProof, snapshot?: TFamilySnapshot): Promise<IIdentitySession> {
    const record = snapshot ? snapshot.session : await this.sessions.read(proof.sessionId);
    if (!record || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.createdAt
      || record.kind !== 'session' && record.kind !== 'program' || record.id !== proof.sessionId || record.personId !== proof.personId || record.revokedAt !== null
      || record.expiresAt * 1000 <= this.now() || proof.expiresAt > record.expiresAt || proof.issuedAt < record.createdAt
      || proof.kind === 'session' && (record.kind !== 'session' || record.grantId !== undefined)
      || proof.kind === 'program' && (record.kind !== 'program' || record.grantId !== proof.grantId)) throw new IdentityError('INVALID_PASS');
    return record;
  }

  private async chain(proof: IAccessProof, session: IIdentitySession, snapshot?: TFamilySnapshot): Promise<IIdentityGrant[]> {
    if (proof.kind === 'session') return [];
    const out: IIdentityGrant[] = [];
    const seen = new Set<string>();
    let id = proof.grantId;
    while (id !== undefined) {
      if (seen.has(id) || out.length >= 9) throw new IdentityError('INVALID_PASS');
      seen.add(id);
      const grant = IdentityGrantPolicy.copy(snapshot ? snapshot.grants.find((one) => one?.id === id) : await this.grants.grant(id));
      if (!grant || grant.id !== id || grant.personId !== proof.personId || grant.sessionId !== proof.sessionId
        || grant.revokedAt !== null || grant.expiresAt * 1000 <= this.now() || grant.expiresAt < proof.expiresAt
        || grant.issuedAt > proof.issuedAt || grant.expiresAt > session.expiresAt) throw new IdentityError('INVALID_PASS');
      if (!out.length && (grant.kind !== proof.kind || grant.audience !== proof.audience || grant.parentTokenId !== proof.parentTokenId)) throw new IdentityError('INVALID_PASS');
      out.push(grant);
      id = grant.parentId;
    }
    if (!out.length || session.kind === 'program' && (out.at(-1)?.id !== session.grantId || out.at(-1)?.kind !== 'program')
      || session.kind === 'session' && out.at(-1)?.kind !== 'delegated') throw new IdentityError('INVALID_PASS');
    return out;
  }

  async read(proof: IAccessProof): Promise<ICurrentIdentity> {
    const checkedAtMs = this.now();
    if (!Number.isSafeInteger(checkedAtMs) || checkedAtMs < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= checkedAtMs) throw new IdentityError('INVALID_PASS');
    // Only one adapter owning both ports can replace their reads with one coherent snapshot.
    const snapshot = Object.is(this.sessions, this.grants) && this.sessions.readFamily
      ? await this.sessions.readFamily(proof.sessionId, proof.kind === 'session' ? undefined : proof.grantId) : undefined;
    const session = await this.session(proof, snapshot);
    const grants = await this.chain(proof, session, snapshot);
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    return { session, grants, checkedAtMs };
  }
}
