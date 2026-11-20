import { IdentityError } from '../errors/identityError';
import { normalizeRemoteStamp } from '../clock';
import type { IBoundedStamp } from '../clock';
import { ProjectAccessRevisions } from './accessRevision';
import { ProjectCataloguePolicy } from './projectCatalogue';
import { AccessPolicy, ProjectAllowances } from './policy';
import { GrantCeilings } from '../grants/ceilings';
import { CurrentIdentity } from './currentIdentity';
import type { TIdentityVerifiedUse } from '../account/activity';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrants } from '../grants/model';
import type { IIdentitySessions } from '../sessions/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader, IProjectAuthorizationSource, IProjectAuthorizationSnapshot, IProjectMutationAccess } from './currentModel';

/** Fresh session/grant status and current project roles, never the signed token's old roles. */
export class CurrentProjectAccess implements ICurrentProjectAccessReader {
  private readonly identity: CurrentIdentity;

  constructor(
    sessions: IIdentitySessions,
    grants: IIdentityGrants,
    private readonly projects: IProjectAuthorizationSource,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
    private readonly observed?: TIdentityVerifiedUse,
  ) {
    this.identity = new CurrentIdentity(sessions, grants, now);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
  }

  private sourceMetadata(source: Awaited<ReturnType<IProjectAuthorizationSource['read']>>, projectId: string): IBoundedStamp {
    if (!source || typeof source !== 'object' || source.projectId !== projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const stamp = normalizeRemoteStamp(source.checkedAtMs, source.expiresAtMs, this.now());
    ProjectAccessRevisions.require(source.accessRevision);
    return stamp;
  }

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    return (await this.resolve(proof, projectId, options)).current;
  }

  /** One fresh source snapshot supplies both the decision and its original source deadline. */
  async readForMutation(proof: IAccessProof, projectId: string): Promise<IProjectMutationAccess> {
    const { current, source, sourceExpiresAtMs } = await this.resolve(proof, projectId, { fresh: true });
    return { current, operations: source.operations.map(({ name, target }) => ({ name, target })), sourceExpiresAtMs, catalogue: ProjectCataloguePolicy.witness(source.catalogue) };
  }

  private async resolve(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean }): Promise<{ current: ICurrentProjectAccess; source: IProjectAuthorizationSnapshot; sourceExpiresAtMs: number }> {
    const started = this.now();
    if (!Number.isSafeInteger(started) || started < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= started) throw new IdentityError('INVALID_PASS');
    if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
    const { session, grants: chain, checkedAtMs: identityCheckedAtMs } = await this.identity.read(proof);
    const fresh = options.fresh === true || this.ttlMs === 0;
    let source = await this.projects.read(proof.personId, projectId, fresh);
    let stamp = this.sourceMetadata(source, projectId);
    if (!fresh && Math.min(stamp.checkedAtMs + this.ttlMs, stamp.expiresAtMs) <= this.now()) {
      // A shorter authority TTL must also bypass an older operation catalogue once.
      source = await this.projects.read(proof.personId, projectId, true);
      stamp = this.sourceMetadata(source, projectId);
    }
    // A zero decision TTL means no retained decision, never permission to use expired source data.
    if (stamp.expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const policy = new AccessPolicy(projectId, source.scopeIds);
    let may = ProjectAllowances.of({ may: source.may }).filter((one) => one.projectId === projectId);
    for (const grant of chain) may = policy.intersect({ may }, GrantCeilings.current(grant.ceiling, projectId, source.scopeIds, source.operations));
    const checkedAtMs = Math.min(started, stamp.checkedAtMs);
    const expiresAtMs = Math.min(checkedAtMs + this.ttlMs, stamp.expiresAtMs, proof.expiresAt * 1000,
      session.expiresAt * 1000, ...chain.map((grant) => grant.expiresAt * 1000));
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    if (this.ttlMs > 0 && expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const current: ICurrentProjectAccess = { cacheable: this.ttlMs > 0, personId: proof.personId, sessionId: proof.sessionId, tokenId: proof.tokenId, audience: proof.audience, kind: proof.kind,
      ...(proof.grantId ? { grantId: proof.grantId } : {}), projectId, accessRevision: source.accessRevision, scopeIds: [...source.scopeIds], may, checkedAtMs, expiresAtMs };
    await this.observed?.(proof, identityCheckedAtMs);
    // A sampled SQL write may wait; it cannot make an expired decision usable.
    const completed = this.now();
    if (!Number.isSafeInteger(completed) || completed < started) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (proof.expiresAt * 1000 <= completed) throw new IdentityError('INVALID_PASS');
    if (stamp.expiresAtMs <= completed || this.ttlMs > 0 && expiresAtMs <= completed) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { current, source, sourceExpiresAtMs: stamp.expiresAtMs };
  }
}
