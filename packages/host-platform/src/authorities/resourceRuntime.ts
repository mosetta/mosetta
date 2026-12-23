import { CurrentProjectAccess, IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof, IProjectAuthorizationSnapshot, IProjectAuthorizationSource } from '@mosetta/identity';
import { SqlIdentitySessions, SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, IResourceAuthorityChallenge, IResourceSourcePolicy, ISqlDatabase, ResourceReservationAuthority } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { FixedCredentialResourceAuthority, MaterializedProjectAuthorization } from './resourceAuthority';
import type { IHostTelemetry } from '../host/hostConfigTypes';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';

export interface IRootResourceRuntimeConfig {
  /** Optional host-owned connection for one resource operation. No transaction or snapshot across checks. */
  readonly withReadDatabase?: <T>(work: (database: ISqlDatabase) => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Only set by a host that guarantees current primary reads in autocommit mode. */
  readonly primaryReadLease?: boolean;
  readonly telemetry?: Pick<IHostTelemetry, 'sink'> | null;
  readonly database: ISqlDatabase;
  readonly ttlMs: number;
  readonly verifier: AccessPassVerifier;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>;
}

export interface IMaterializedSnapshotSlot {
  current: { readonly key: string; readonly value: IProjectAuthorizationSnapshot; readonly cachedAtMs: number } | null;
}

export interface IResourceSourceSlot {
  current: { readonly value: Awaited<ReturnType<SqlProjectResourceCatalogues['source']>>; readonly checkedAtMs: number } | null;
}

export interface IRootResourceRuntimeOptions {
  readonly metadataPermission?: (challenge: IResourceAuthorityChallenge) => { readonly permission: string; readonly scopeId: string };
  /** Root-only fresh source policy checker. Primary SQL repeats its exact seal in the atomic guard. */
  readonly sourcePolicy?: () => Promise<IResourceSourcePolicy>;
  /** For ready=0 project bootstrap or multi-step scoped mutations: materialize the permission catalogue once per short horizon while SQL still enforces every live guard. */
  readonly reuseMaterializedSnapshot?: boolean;
  /** Optional invocation-scoped snapshot slot (plain resolved value, never a cross-request Promise). */
  readonly materializedSnapshotSlot?: IMaterializedSnapshotSlot;
  /** Optional invocation-scoped source metadata slot (plain resolved value; SQL guards still verify live source state). */
  readonly sourceSlot?: IResourceSourceSlot;
}

export interface IRootResourceRuntime {
  readonly proof: IAccessProof;
  readonly source: Awaited<ReturnType<SqlProjectResourceCatalogues['source']>>;
  readonly registry: SqlRegistry;
  readonly sessions: SqlIdentitySessions;
  readonly projects: IProjectAuthorizationSource;
  readonly current: CurrentProjectAccess;
  readonly authority: ResourceReservationAuthority;
  readonly providers: readonly IStoreConnector[];
}

async function loadResourceSource(
  catalogues: SqlProjectResourceCatalogues,
  projectId: string,
  options: { readonly reuseHorizonMs: number; readonly sourceSlot?: IResourceSourceSlot },
): Promise<Awaited<ReturnType<SqlProjectResourceCatalogues['source']>>> {
  const now = Date.now();
  const held = options.sourceSlot?.current;
  if (held && held.value.project.id === projectId && options.reuseHorizonMs > 0
    && now >= held.checkedAtMs && now - held.checkedAtMs < options.reuseHorizonMs) {
    return held.value;
  }
  const source = await catalogues.source(projectId);
  if (options.sourceSlot) options.sourceSlot.current = { value: source, checkedAtMs: now };
  return source;
}

function createReusableProjectSource(
  materialized: IProjectAuthorizationSource,
  slot: IMaterializedSnapshotSlot,
  reuseHorizonMs: number,
): IProjectAuthorizationSource {
  return {
    async read(personId: string, targetProjectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
      const key = `${personId}\0${targetProjectId}`;
      const now = Date.now();
      const held = slot.current;
      if (held && held.key === key && reuseHorizonMs > 0
        && held.value.expiresAtMs > now && now >= held.value.checkedAtMs
        && now >= held.cachedAtMs && now - held.cachedAtMs < reuseHorizonMs) {
        return {
          ...held.value,
          scopeIds: [...held.value.scopeIds],
          operations: [...held.value.operations],
          may: held.value.may.map((one) => ({ ...one })),
          checkedAtMs: Math.min(now, held.value.checkedAtMs),
        };
      }
      const value = await materialized.read(personId, targetProjectId, fresh);
      slot.current = { key, value, cachedAtMs: Date.now() };
      return value;
    },
  };
}

/** Event-local composition only; never cache this result or expose its registry/current/provider ports. */
export async function rootResourceRuntime(
  ...args: [config: IRootResourceRuntimeConfig, projectId: string, originalPass: string, options?: IRootResourceRuntimeOptions]
): Promise<IRootResourceRuntime> {
  const [config, projectId, originalPass, options = {}] = args;
  const proof = await config.verifier.verify(originalPass);
  const catalogues = new SqlProjectResourceCatalogues(config.database, config.primaryReadLease);
  const reuseHorizonMs = Math.min(2_000, Math.floor(config.ttlMs / 4));
  const source = await loadResourceSource(catalogues, projectId, { reuseHorizonMs, sourceSlot: options.sourceSlot });
  if (source.project.status !== 'active' || !source.sourceKey) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const registry = new SqlRegistry(config.database);
  const sessions = new SqlIdentitySessions(config.database);
  const providers = config.providers(source.project);
  // Only the very same source object in this phase can use these connectors.
  // A generation retry loads its own storage and palette ownership from the primary.
  const providersOf = (project: IProjectRecord) => project === source.project ? providers : config.providers(project);
  const materialized = new MaterializedProjectAuthorization(catalogues, registry, source.sourceKey, providersOf, config.permissions, Date.now, source);
  const projects = (options.reuseMaterializedSnapshot || options.materializedSnapshotSlot)
    ? createReusableProjectSource(materialized, options.materializedSnapshotSlot ?? { current: null }, reuseHorizonMs)
    : materialized;
  const current = new CurrentProjectAccess(sessions, sessions, projects, Date.now, config.ttlMs);
  const authority = new FixedCredentialResourceAuthority(originalPass, config.verifier, current, options.metadataPermission, options.sourcePolicy).authority;
  return { proof, source, registry, sessions, projects, current, authority, providers };
}
