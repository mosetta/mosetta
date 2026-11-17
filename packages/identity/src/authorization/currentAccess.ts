import { IdentityError } from '../errors/identityError';
import { ProjectAccessRevisions } from './accessRevision';
import { AccessPolicy, ProjectAllowances } from './policy';
import { GrantCeilings } from '../grants/ceilings';
import { CurrentIdentity } from './currentIdentity';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrants } from '../grants/model';
import type { IIdentitySessions } from '../sessions/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader, IProjectAuthorizationSource } from './currentModel';

/** Fresh session/grant status and current project roles, never the signed token's old roles. */
export class CurrentProjectAccess implements ICurrentProjectAccessReader {
  private readonly identity: CurrentIdentity;

  constructor(
    sessions: IIdentitySessions,
    grants: IIdentityGrants,
    private readonly projects: IProjectAuthorizationSource,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
  ) {
    this.identity = new CurrentIdentity(sessions, grants, now);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
  }

  private sourceMetadata(source: Awaited<ReturnType<IProjectAuthorizationSource['read']>>, projectId: string): void {
    if (!source || typeof source !== 'object' || source.projectId !== projectId || !Number.isSafeInteger(source.checkedAtMs)
      || source.checkedAtMs < 0 || source.checkedAtMs > this.now() || !Number.isSafeInteger(source.expiresAtMs)
      || source.expiresAtMs < source.checkedAtMs) throw new IdentityError('IDENTITY_UNAVAILABLE');
    ProjectAccessRevisions.require(source.accessRevision);
  }

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    const started = this.now();
    if (!Number.isSafeInteger(started) || started < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= started) throw new IdentityError('INVALID_PASS');
    if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
    const { session, grants: chain } = await this.identity.read(proof);
    const fresh = options.fresh === true || this.ttlMs === 0;
    let source = await this.projects.read(proof.personId, projectId, fresh);
    this.sourceMetadata(source, projectId);
    if (!fresh && Math.min(source.checkedAtMs + this.ttlMs, source.expiresAtMs) <= this.now()) {
      // A shorter authority TTL must also bypass an older operation catalogue once.
      source = await this.projects.read(proof.personId, projectId, true);
      this.sourceMetadata(source, projectId);
    }
    // A zero decision TTL means no retained decision, never permission to use expired source data.
    if (source.expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const policy = new AccessPolicy(projectId, source.scopeIds);
    let may = ProjectAllowances.of({ may: source.may }).filter((one) => one.projectId === projectId);
    for (const grant of chain) may = policy.intersect({ may }, GrantCeilings.current(grant.ceiling, projectId, source.scopeIds, source.operations));
    const checkedAtMs = Math.min(started, source.checkedAtMs);
    const expiresAtMs = Math.min(checkedAtMs + this.ttlMs, source.expiresAtMs, proof.expiresAt * 1000,
      session.expiresAt * 1000, ...chain.map((grant) => grant.expiresAt * 1000));
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    if (this.ttlMs > 0 && expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { cacheable: this.ttlMs > 0, personId: proof.personId, sessionId: proof.sessionId, tokenId: proof.tokenId, audience: proof.audience, kind: proof.kind,
      ...(proof.grantId ? { grantId: proof.grantId } : {}), projectId, accessRevision: source.accessRevision, scopeIds: [...source.scopeIds], may, checkedAtMs, expiresAtMs };
  }
}
