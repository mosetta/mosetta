import { AccessPolicy, RolePolicy } from '@mosetta/identity/authorization';
import { CurrentProjectAccess, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof, IProjectAuthorizationSnapshot, IProjectAuthorizationSource } from '@mosetta/identity';
import { ResourceReservationAuthority, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IProjectRegistry, IProjectRecord, IResourceAuthorityChallenge, IResourceSourcePolicy } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';

/** Private mutation source. One primary source snapshot and CAS materialization define the known catalogue. */
export class MaterializedProjectAuthorization implements IProjectAuthorizationSource {
  constructor(private readonly catalogues: SqlProjectResourceCatalogues, private readonly roles: Pick<IProjectRegistry, 'roleState'>,
    private readonly sourceKey: string, private readonly providers: (project: IProjectRecord) => readonly IStoreConnector[],
    private readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>, private readonly now: () => number = Date.now) {}

  async read(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
    if (!fresh) throw new IdentityError('INVALID_REQUEST');
    const started = this.now();
    const source = await this.catalogues.source(projectId);
    if (source.sourceKey !== this.sourceKey || source.project.status !== 'active') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const external = await this.permissions.snapshot(this.providers(source.project), source.project.disabledDistributions, true);
    const materialized = await this.catalogues.materialize(source, this.sourceKey, external.entries, external.checkedAtMs, external.expiresAtMs ?? Number.MAX_SAFE_INTEGER);
    const state = await this.roles.roleState(projectId, [personId]);
    if (!state || state.projectId !== projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const policy = new RolePolicy(projectId, state.roles, state.scopeIds, materialized.operations);
    return { projectId, accessRevision: state.revision, catalogue: materialized.witness, scopeIds: [...state.scopeIds], operations: materialized.operations,
      may: state.humanIds.includes(personId) ? policy.expand(state.members.filter((one) => one.userId === personId).map(({ roleId }) => ({ roleId }))) : [],
      checkedAtMs: Math.min(started, materialized.checkedAtMs), expiresAtMs: materialized.expiresAtMs };
  }
}

/** Per invocation only. The raw pass stays here, never in SQL or a palette capability. */
export class FixedCredentialResourceAuthority {
  readonly authority: ResourceReservationAuthority;

  readonly #token: string;

  #proof: IAccessProof | null = null;

  constructor(token: string, verifier: AccessPassVerifier, current: CurrentProjectAccess,
    metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string }, sourcePolicy?: () => Promise<IResourceSourcePolicy>) {
    this.#token = token;
    this.authority = new ResourceReservationAuthority(async (challenge) => {
      let proof = this.#proof;
      if (!proof) {
        proof = await verifier.verify(this.#token);
        this.#proof = proof;
      } else if (proof.expiresAt * 1000 <= Date.now()) {
        throw new IdentityError('INVALID_PASS');
      }
      const { intent, ownership } = challenge;
      if (intent.projectId !== ownership.projectId || intent.resourceId !== ownership.resourceId || ownership.scopeId === null || ownership.state !== 'live') throw new IdentityError('FORBIDDEN');
      const result = await current.readForMutation(proof, intent.projectId);
      const policy = new AccessPolicy(intent.projectId, result.current.scopeIds);
      const permission = intent.operation === 'save' ? 'content.edit' : intent.operation === 'publish' ? 'content.publish'
        : intent.operation === 'delete' ? 'content.delete' : intent.operation === 'move' ? 'resource.move' : null;
      const target = permission ? { permission, scopeId: ownership.scopeId } : metadataPermission?.(challenge);
      if (!target || !policy.can(result.current, target.permission, target.scopeId)
        || intent.operation === 'move' && (!intent.move || !policy.can(result.current, 'resource.move', intent.move.scopeId))) throw new IdentityError('FORBIDDEN');
      return { ...(sourcePolicy ? { sourcePolicy: await sourcePolicy() } : {}), proof, catalogue: result.catalogue, accessRevision: result.current.accessRevision, checkedAtMs: result.current.checkedAtMs,
        decisionDeadlineMs: result.current.expiresAtMs, sourceDeadlineMs: result.sourceExpiresAtMs, cacheable: result.current.cacheable,
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)) };
    });
  }
}
