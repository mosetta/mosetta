import { CurrentProjectAccess, IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import { SqlRegistry, SqlIdentitySessions, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, IResourceSourcePolicy, IResourceAuthorityChallenge } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { FixedCredentialResourceAuthority, MaterializedProjectAuthorization } from './resourceAuthority';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';

export interface IRootResourceRuntimeConfig {
  readonly database: ISqlDatabase;
  readonly ttlMs: number;
  readonly verifier: AccessPassVerifier;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly permissions: ProjectPermissionCatalogues;
}
export interface IRootResourceRuntimeOptions {
  readonly metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string };
  /** Root-only fresh source policy checker. Primary SQL repeats its exact seal in the atomic guard. */
  readonly sourcePolicy?: () => Promise<IResourceSourcePolicy>;
}

/** Event-local composition only; never cache this result or expose its registry/current/provider ports. */
export async function rootResourceRuntime(config: IRootResourceRuntimeConfig, projectId: string, originalPass: string, options: IRootResourceRuntimeOptions = {}) {
  await config.verifier.verify(originalPass);
  const catalogues = new SqlProjectResourceCatalogues(config.database);
  const source = await catalogues.source(projectId);
  if (source.project.status !== 'active' || !source.sourceKey) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const registry = new SqlRegistry(config.database);
  const sessions = new SqlIdentitySessions(config.database);
  const projects = new MaterializedProjectAuthorization(catalogues, registry, source.sourceKey, config.providers, config.permissions);
  const current = new CurrentProjectAccess(sessions, sessions, projects, Date.now, config.ttlMs);
  const authority = new FixedCredentialResourceAuthority(originalPass, config.verifier, current, options.metadataPermission, options.sourcePolicy).authority;
  return { source, registry, sessions, projects, current, authority, providers: config.providers(source.project) };
}
