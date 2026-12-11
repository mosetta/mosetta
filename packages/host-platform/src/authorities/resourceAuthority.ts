import { AccessPolicy, RolePolicy } from '@mosetta/identity/authorization';
import { CurrentProjectAccess, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof, IProjectAuthorizationSnapshot, IProjectAuthorizationSource } from '@mosetta/identity';
import { ResourceReservationAuthority, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IMaterializedResourceCatalogue, IProjectRecord, IProjectRegistry, IResourceAuthorityChallenge, IResourceAuthorityCheck, IResourceCatalogueSource, IResourceSourcePolicy } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';

/** Private mutation source. One primary source snapshot and CAS materialization define the known catalogue. */
export class MaterializedProjectAuthorization implements IProjectAuthorizationSource {
  private readonly catalogues: SqlProjectResourceCatalogues;

  private readonly roles: Pick<IProjectRegistry, 'roleState'>;

  private readonly sourceKey: string;

  private readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];

  private readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>;

  private readonly now: () => number;

  private initialSource: IResourceCatalogueSource | null;

  constructor(
    ...args: [
      catalogues: SqlProjectResourceCatalogues,
      roles: Pick<IProjectRegistry, 'roleState'>,
      sourceKey: string,
      providers: (project: IProjectRecord) => readonly IStoreConnector[],
      permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>,
      now?: () => number,
      initialSource?: IResourceCatalogueSource,
    ]
  ) {
    const [catalogues, roles, sourceKey, providers, permissions, now = Date.now, initialSource = null] = args;
    this.catalogues = catalogues;
    this.roles = roles;
    this.sourceKey = sourceKey;
    this.providers = providers;
    this.permissions = permissions;
    this.now = now;
    this.initialSource = initialSource;
  }

  async read(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
    if (!fresh) throw new IdentityError('INVALID_REQUEST');
    const started = this.now();
    const cachedSource = this.initialSource?.project.id === projectId ? this.initialSource : null;
    this.initialSource = null;
    const [materialized, state] = await Promise.all([
      (cachedSource ? Promise.resolve(cachedSource) : this.catalogues.source(projectId)).then((source) => this.materialize(source, true)),
      this.roles.roleState(projectId, [personId]),
    ]);
    if (!state || state.projectId !== projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const policy = new RolePolicy(projectId, state.roles, state.scopeIds, materialized.operations);
    return {
      projectId,
      accessRevision: state.revision,
      catalogue: materialized.witness,
      scopeIds: [...state.scopeIds],
      operations: materialized.operations,
      may: state.humanIds.includes(personId) ? policy.expand(state.members.filter((one) => one.userId === personId).map(({ roleId }) => ({ roleId }))) : [],
      checkedAtMs: Math.min(started, materialized.checkedAtMs),
      expiresAtMs: materialized.expiresAtMs,
    };
  }

  private async materialize(source: IResourceCatalogueSource, retryOnChange: boolean): Promise<IMaterializedResourceCatalogue> {
    if (source.sourceKey !== this.sourceKey || source.project.status !== 'active') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const external = await this.permissions.snapshot(this.providers(source.project), source.project.disabledDistributions, true);
    try {
      return await this.catalogues.materialize(source, this.sourceKey, external.entries, external.checkedAtMs, external.expiresAtMs ?? Number.MAX_SAFE_INTEGER);
    } catch (error) {
      if (!retryOnChange || !(error instanceof IdentityError) || error.code !== 'IDENTITY_UNAVAILABLE') throw error;
      const current = await this.catalogues.source(source.project.id);
      if (current.sourceKey !== this.sourceKey || current.sourceGeneration <= source.sourceGeneration) throw error;
      // An attachment can advance the generation during catalog I/O. Rebuild under the original source key.
      return this.materialize(current, false);
    }
  }
}

const OPERATION_PERMISSION: Readonly<Record<string, string | undefined>> = {
  save: 'content.edit',
  publish: 'content.publish',
  delete: 'content.delete',
  move: 'resource.move',
};

function targetPermissionOf(
  challenge: IResourceAuthorityChallenge,
  metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string },
): { readonly permission: string; readonly scopeId: string } | undefined {
  const permission = OPERATION_PERMISSION[challenge.intent.operation];
  return permission && challenge.ownership.scopeId !== null
    ? { permission, scopeId: challenge.ownership.scopeId }
    : metadataPermission?.(challenge);
}

/** Per invocation only. The raw pass stays here, never in SQL or a palette capability. */
export class FixedCredentialResourceAuthority {
  readonly authority: ResourceReservationAuthority;

  readonly #token: string;

  #proof: IAccessProof | null = null;

  constructor(
    ...args: [
      token: string,
      verifier: AccessPassVerifier,
      current: CurrentProjectAccess,
      metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string },
      sourcePolicy?: () => Promise<IResourceSourcePolicy>,
    ]
  ) {
    const [token, verifier, current, metadataPermission, sourcePolicy] = args;
    this.#token = token;
    const authorize = async (challenges: readonly IResourceAuthorityChallenge[]): Promise<IResourceAuthorityCheck> => {
      let proof = this.#proof;
      if (!proof) {
        proof = await verifier.verify(this.#token);
        this.#proof = proof;
      } else if (proof.expiresAt * 1000 <= Date.now()) {
        throw new IdentityError('INVALID_PASS');
      }
      const projectId = challenges[0].intent.projectId;
      const result = await current.readForMutation(proof, projectId);
      const policy = new AccessPolicy(projectId, result.current.scopeIds);
      for (const challenge of challenges) {
        const { intent, ownership } = challenge;
        if (intent.projectId !== projectId || projectId !== ownership.projectId || intent.resourceId !== ownership.resourceId
          || ownership.scopeId === null || ownership.state !== 'live') throw new IdentityError('FORBIDDEN');
        const target = targetPermissionOf(challenge, metadataPermission);
        if (!target || !policy.can(result.current, target.permission, target.scopeId)
          || (intent.operation === 'move' && (!intent.move || !policy.can(result.current, 'resource.move', intent.move.scopeId)))) {
          throw new IdentityError('FORBIDDEN');
        }
      }
      return {
        ...(sourcePolicy ? { sourcePolicy: await sourcePolicy() } : {}),
        proof,
        catalogue: result.catalogue,
        accessRevision: result.current.accessRevision,
        checkedAtMs: result.current.checkedAtMs,
        decisionDeadlineMs: result.current.expiresAtMs,
        sourceDeadlineMs: result.sourceExpiresAtMs,
        cacheable: result.current.cacheable,
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
      };
    };
    this.authority = new ResourceReservationAuthority((challenge) => authorize([challenge]), authorize);
  }
}
