import { CurrentProjectAccess, IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier, IProjectAuthorizationSnapshot, IProjectAuthorizationSource } from '@mosetta/identity';
import { SqlIdentitySessions, SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, IResourceAuthorityChallenge, IResourceSourcePolicy, ISqlDatabase, ResourceReservationAuthority } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { FixedCredentialResourceAuthority, MaterializedProjectAuthorization } from './resourceAuthority';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';

export interface IRootResourceRuntimeConfig {
  readonly database: ISqlDatabase;
  readonly ttlMs: number;
  readonly verifier: AccessPassVerifier;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>;
}

export interface IRootResourceRuntimeOptions {
  readonly metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string };
  /** Root-only fresh source policy checker. Primary SQL repeats its exact seal in the atomic guard. */
  readonly sourcePolicy?: () => Promise<IResourceSourcePolicy>;
  /** For ready=0 project bootstrap only: materialize the permission catalogue once per creation request while SQL still enforces every live guard. */
  readonly reuseMaterializedSnapshot?: boolean;
}

export interface IRootResourceRuntime {
  readonly source: Awaited<ReturnType<SqlProjectResourceCatalogues['source']>>;
  readonly registry: SqlRegistry;
  readonly sessions: SqlIdentitySessions;
  readonly projects: IProjectAuthorizationSource;
  readonly current: CurrentProjectAccess;
  readonly authority: ResourceReservationAuthority;
  readonly providers: readonly IStoreConnector[];
}

/** Event-local composition only; never cache this result or expose its registry/current/provider ports. */
export async function rootResourceRuntime(
  ...args: [config: IRootResourceRuntimeConfig, projectId: string, originalPass: string, options?: IRootResourceRuntimeOptions]
): Promise<IRootResourceRuntime> {
  const [config, projectId, originalPass, options = {}] = args;
  await config.verifier.verify(originalPass);
  const catalogues = new SqlProjectResourceCatalogues(config.database);
  const source = await catalogues.source(projectId);
  if (source.project.status !== 'active' || !source.sourceKey) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const registry = new SqlRegistry(config.database);
  const sessions = new SqlIdentitySessions(config.database);
  const materialized = new MaterializedProjectAuthorization(catalogues, registry, source.sourceKey, config.providers, config.permissions);
  let heldSnapshot: { readonly key: string; readonly value: IProjectAuthorizationSnapshot } | null = null;
  const projects: IProjectAuthorizationSource = options.reuseMaterializedSnapshot
    ? {
      async read(personId: string, targetProjectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
        const key = `${personId}\0${targetProjectId}`;
        const now = Date.now();
        const reuseHorizonMs = Math.min(2_000, Math.floor(config.ttlMs / 4));
        if (heldSnapshot && heldSnapshot.key === key && reuseHorizonMs > 0
          && heldSnapshot.value.expiresAtMs > now && now - heldSnapshot.value.checkedAtMs < reuseHorizonMs) {
          return {
            ...heldSnapshot.value,
            scopeIds: [...heldSnapshot.value.scopeIds],
            operations: [...heldSnapshot.value.operations],
            may: heldSnapshot.value.may.map((one) => ({ ...one })),
            checkedAtMs: Math.min(now, heldSnapshot.value.checkedAtMs),
          };
        }
        const value = await materialized.read(personId, targetProjectId, fresh);
        heldSnapshot = { key, value };
        return value;
      },
    }
    : materialized;
  const current = new CurrentProjectAccess(sessions, sessions, projects, Date.now, config.ttlMs);
  const authority = new FixedCredentialResourceAuthority(originalPass, config.verifier, current, options.metadataPermission, options.sourcePolicy).authority;
  return { source, registry, sessions, projects, current, authority, providers: config.providers(source.project) };
}
