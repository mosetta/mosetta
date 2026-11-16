import { IdentityError } from '../errors/identityError';
import { AccessPolicy, ProjectAllowances } from './policy';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityGrantPolicy } from '../grants/grantPolicy';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrant, IIdentityGrants } from '../grants/model';
import type { IIdentitySession, IIdentitySessions } from '../sessions/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader, IProjectAuthorizationSource } from './currentModel';

/** Fresh session/grant status and current project roles, never the signed token's old roles. */
export class CurrentProjectAccess implements ICurrentProjectAccessReader {
  constructor(
    private readonly sessions: IIdentitySessions,
    private readonly grants: IIdentityGrants,
    private readonly projects: IProjectAuthorizationSource,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
  }

  private async session(proof: IAccessProof): Promise<IIdentitySession> {
    const record = await this.sessions.read(proof.sessionId);
    if (!record || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.createdAt
      || record.kind !== 'session' && record.kind !== 'program' || record.id !== proof.sessionId || record.personId !== proof.personId || record.revokedAt !== null
      || record.expiresAt * 1000 <= this.now() || proof.expiresAt > record.expiresAt || proof.issuedAt < record.createdAt
      || proof.kind === 'session' && (record.kind !== 'session' || record.grantId !== undefined)
      || proof.kind === 'program' && (record.kind !== 'program' || record.grantId !== proof.grantId)) throw new IdentityError('INVALID_PASS');
    return record;
  }

  private async chain(proof: IAccessProof, session: IIdentitySession): Promise<IIdentityGrant[]> {
    if (proof.kind === 'session') return [];
    const out: IIdentityGrant[] = [];
    const seen = new Set<string>();
    let id = proof.grantId;
    while (id !== undefined) {
      if (seen.has(id) || out.length >= 9) throw new IdentityError('INVALID_PASS');
      seen.add(id);
      const grant = IdentityGrantPolicy.copy(await this.grants.grant(id));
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

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    const started = this.now();
    if (!Number.isSafeInteger(started) || started < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= started) throw new IdentityError('INVALID_PASS');
    if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
    const session = await this.session(proof);
    const [chain, source] = await Promise.all([this.chain(proof, session), this.projects.read(proof.personId, projectId, options.fresh === true || this.ttlMs === 0)]);
    if (source.projectId !== projectId || !Number.isSafeInteger(source.checkedAtMs) || source.checkedAtMs > this.now()
      || !Number.isSafeInteger(source.expiresAtMs) || source.expiresAtMs < source.checkedAtMs) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const policy = new AccessPolicy(projectId, source.scopeIds);
    let may = ProjectAllowances.of({ may: source.may }).filter((one) => one.projectId === projectId);
    for (const grant of chain) may = policy.intersect({ may }, GrantCeilings.current(grant.ceiling, projectId, source.scopeIds, source.operations));
    const checkedAtMs = Math.min(started, source.checkedAtMs);
    const expiresAtMs = Math.min(checkedAtMs + this.ttlMs, source.expiresAtMs, proof.expiresAt * 1000,
      session.expiresAt * 1000, ...chain.map((grant) => grant.expiresAt * 1000));
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    if (this.ttlMs > 0 && expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { cacheable: this.ttlMs > 0, personId: proof.personId, sessionId: proof.sessionId, tokenId: proof.tokenId, audience: proof.audience, kind: proof.kind,
      ...(proof.grantId ? { grantId: proof.grantId } : {}), projectId, scopeIds: [...source.scopeIds], may, checkedAtMs, expiresAtMs };
  }
}
