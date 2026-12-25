import { CurrentIdentity, GrantCeilings, IdentityError, ProjectAccessRevisions, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityPersonAccess, IIdentityRequestCaller } from '@mosetta/identity';
import { AccessPolicy, ProjectAllowances, RolePolicy } from '@mosetta/identity/authorization';
import type { IOperationDefinition, IRoleDefinition } from '@mosetta/identity/authorization';
import { SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IProjectRecord, IResourceCatalogueSource, ISqlDatabase, TProjectMode, TProjectStatus } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import type { PlatformActor } from '../authorities/platform/platformActor';
import { ProjectPermissionsUnavailable } from '../permissions/projectPermissions';
import type { IPermissionCatalogueSnapshot, ProjectPermissionCatalogues } from '../permissions/projectPermissions';
import { logTelemetry, safeErrorOf } from '../platform/telemetry';

interface IBatchedProjectRow {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string | null;
  readonly status: TProjectStatus;
  readonly ready: number;
  readonly mode: TProjectMode;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly created_at: string;
  readonly public_origin: string | null;
  readonly disabled_distributions: string | null;
  readonly source_key: string | null;
  readonly source_generation?: number | null;
  readonly catalogue_revision?: number | null;
  readonly operations_json: string | null;
  readonly revision: number | null;
  readonly scope_ids: string;
  readonly roles: string;
  readonly member_roles: string;
  readonly attachments: string;
  readonly is_human: number;
}

interface TPendingProject {
  readonly projectId: string;
  readonly resolve: (value: IIdentityRequestCaller | null) => void;
  readonly reject: (error: unknown) => void;
}

interface IResolvedOperations {
  readonly operations: readonly IOperationDefinition[];
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

export interface IProjectBatcherConfig {
  readonly database: ISqlDatabase;
  readonly ttlMs: number;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly permissions: Pick<ProjectPermissionCatalogues, 'snapshot'>;
  readonly actor: PlatformActor;
  readonly currentIdentity: CurrentIdentity;
  readonly identity: () => Promise<IIdentityPersonAccess>;
}

const BATCH_PROJECTS_SQL = 'SELECT p.id, p.subdomain, p.namespace, p.status, p.ready, p.mode, '
  + 'p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.disabled_distributions, '
  + 'c.source_key, c.source_generation, c.revision AS catalogue_revision, c.operations_json, v.revision, '
  + '(SELECT json_group_array(id) FROM project_scopes WHERE project_id = p.id) AS scope_ids, '
  + '(SELECT json_group_array(json_object(\'projectId\', project_id, \'id\', id, \'title\', title, \'allowances\', json(allowances), \'includes\', json(includes))) '
  + 'FROM (SELECT * FROM project_roles WHERE project_id = p.id ORDER BY id)) AS roles, '
  + '(SELECT json_group_array(role_id) FROM (SELECT role_id FROM grants WHERE project_id = p.id AND user_id = ? ORDER BY role_id)) AS member_roles, '
  + '(SELECT json_group_array(json_object(\'brand\', brand, \'served\', served_by, \'owner\', owner_subdomain)) '
  + 'FROM (SELECT a.brand, a.served_by, owner.subdomain AS owner_subdomain FROM palette_attachments a '
  + 'LEFT JOIN tile_palettes tp ON tp.brand = a.brand LEFT JOIN projects owner ON owner.id = tp.project_id '
  + 'WHERE a.project_id = p.id ORDER BY a.attached_at, a.brand)) AS attachments, '
  + 'EXISTS (SELECT 1 FROM identities WHERE user_id = ? AND subject IS NOT NULL) AS is_human '
  + 'FROM projects p '
  + 'LEFT JOIN project_resource_catalogues c ON c.project_id = p.id '
  + 'LEFT JOIN project_access_versions v ON v.project_id = p.id '
  + 'WHERE p.id IN (SELECT value FROM json_each(?))';

const SNAPSHOT_RETRY_DELAY_MS = 25;

async function snapshotWithRetry(
  permissions: Pick<ProjectPermissionCatalogues, 'snapshot'>,
  providers: readonly IStoreConnector[],
  disabled: readonly string[],
): Promise<IPermissionCatalogueSnapshot> {
  try {
    return await permissions.snapshot(providers, disabled, false);
  } catch (error) {
    if (!(error instanceof ProjectPermissionsUnavailable)) throw error;
    // safe: one short retry absorbs transient CDN or network blips during account listing
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_RETRY_DELAY_MS));
    return permissions.snapshot(providers, disabled, false);
  }
}

async function warmProjectCatalogue(
  database: ISqlDatabase,
  record: IProjectRecord,
  input: {
    readonly sourceKey: string;
    readonly sourceGeneration: number;
    readonly catalogueRevision: number;
    readonly resolved: IResolvedOperations;
  },
): Promise<void> {
  const { sourceKey, sourceGeneration, catalogueRevision, resolved } = input;
  if (resolved.expiresAtMs <= Date.now()) return;
  const source: IResourceCatalogueSource = {
    project: record,
    sourceKey,
    sourceGeneration,
    revision: catalogueRevision,
  };
  try {
    await new SqlProjectResourceCatalogues(database).materialize(
      source,
      sourceKey,
      resolved.operations,
      resolved.checkedAtMs,
      resolved.expiresAtMs,
    );
  } catch (error) {
    // safe: best-effort catalogue warm-up never blocks reads (e.g. active publish or concurrent CAS)
    logTelemetry('warn', 'permissions.catalogue.warm_skipped', {
      projectId: record.id,
      subdomain: record.subdomain,
      error: safeErrorOf(error),
    });
  }
}

async function loadRowOperations(
  config: IProjectBatcherConfig,
  fallbackOps: Map<string, Promise<IResolvedOperations>>,
  options: { readonly row: IBatchedProjectRow; readonly disabled: readonly string[]; readonly attached: readonly { brand: string; served: string | null; owner?: string | null }[]; readonly started: number },
): Promise<IResolvedOperations> {
  const { row, disabled, attached, started } = options;
  if (row.operations_json !== null) {
    const parsed = ProjectCataloguePolicy.operations(JSON.parse(row.operations_json) as IOperationDefinition[]);
    return { operations: parsed, checkedAtMs: started, expiresAtMs: Number.MAX_SAFE_INTEGER };
  }
  const paletteOwners: Record<string, string> = {};
  for (const one of attached) {
    if (one.owner) paletteOwners[one.brand] = one.owner;
  }
  const record: IProjectRecord = {
    id: row.id, subdomain: row.subdomain, namespace: row.namespace ?? row.subdomain,
    status: row.status, ready: row.ready === 1, mode: row.mode,
    storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
    createdAt: row.created_at, publicOrigin: row.public_origin,
    disabledDistributions: disabled,
    palettes: attached.map((one) => one.brand),
    servedPalettes: attached.filter((one) => one.served !== null).map((one) => one.brand),
    ...(Object.keys(paletteOwners).length > 0 ? { paletteOwners } : {}),
  };
  const providers = config.providers(record);
  const codeProviders = providers.filter((one) => one.store === 'public-code' || one.store === 'private-code');
  const key = JSON.stringify([codeProviders, [...new Set(disabled)].sort()]);
  let held = fallbackOps.get(key);
  if (!held) {
    held = snapshotWithRetry(config.permissions, providers, disabled).then((snap) => ({
      operations: ProjectCataloguePolicy.operations(snap.entries),
      checkedAtMs: Math.min(started, snap.checkedAtMs),
      expiresAtMs: snap.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
    }));
    fallbackOps.set(key, held);
  }
  const resolved = await held;
  if (row.source_key && typeof row.source_generation === 'number' && typeof row.catalogue_revision === 'number') {
    await warmProjectCatalogue(config.database, record, {
      sourceKey: row.source_key,
      sourceGeneration: row.source_generation,
      catalogueRevision: row.catalogue_revision,
      resolved,
    });
  }
  return resolved;
}

function parseRowMetadata(row: IBatchedProjectRow): {
  readonly disabled: string[];
  readonly attached: { brand: string; served: string | null }[];
  readonly scopeIds: string[];
  readonly roles: IRoleDefinition[];
  readonly memberRoles: string[];
} {
  const disabled = row.disabled_distributions === null ? [] : JSON.parse(row.disabled_distributions) as unknown;
  const attached = JSON.parse(row.attachments) as { brand: string; served: string | null }[];
  if (!Array.isArray(disabled) || !disabled.every((one: unknown) => typeof one === 'string') || !Array.isArray(attached)) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return {
    disabled,
    attached,
    scopeIds: JSON.parse(row.scope_ids) as string[],
    roles: JSON.parse(row.roles) as IRoleDefinition[],
    memberRoles: JSON.parse(row.member_roles) as string[],
  };
}

async function resolveProjectAccessRow(
  config: IProjectBatcherConfig,
  fallbackOps: Map<string, Promise<IResolvedOperations>>,
  options: {
    readonly projectId: string;
    readonly row: IBatchedProjectRow | undefined;
    readonly selected: IIdentityPersonAccess;
    readonly session: Awaited<ReturnType<CurrentIdentity['read']>>['session'];
    readonly chain: Awaited<ReturnType<CurrentIdentity['read']>>['grants'];
    readonly started: number;
  },
): Promise<IIdentityRequestCaller | null> {
  const { projectId, row, selected, session, chain, started } = options;
  if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
  if (!row || row.status !== 'active' || row.ready !== 1) return null;
  if (!row.source_key || row.revision === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
  ProjectAccessRevisions.require(row.revision);
  const { disabled, attached, scopeIds, roles, memberRoles } = parseRowMetadata(row);
  const { operations, checkedAtMs: sourceCheckedAtMs, expiresAtMs: sourceExpiresAtMs } = await loadRowOperations(config, fallbackOps, { row, disabled, attached, started });
  if (sourceExpiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');

  const rolePolicy = new RolePolicy(projectId, roles, scopeIds, operations);
  const expanded = row.is_human === 1 ? rolePolicy.expand(memberRoles.map((roleId) => ({ roleId }))) : [];
  const accessPolicy = new AccessPolicy(projectId, scopeIds);
  let may = ProjectAllowances.of({ may: expanded }).filter((one) => one.projectId === projectId);
  for (const grant of chain) {
    may = accessPolicy.intersect({ may }, GrantCeilings.current(grant.ceiling, projectId, scopeIds, operations));
  }
  const { proof } = selected;
  const checkedAtMs = Math.min(started, sourceCheckedAtMs);
  const expiresAtMs = Math.min(checkedAtMs + config.ttlMs, sourceExpiresAtMs, proof.expiresAt * 1000, session.expiresAt * 1000, ...chain.map((grant) => grant.expiresAt * 1000));
  const completed = Date.now();
  if (proof.expiresAt * 1000 <= completed) throw new IdentityError('INVALID_PASS');
  if (sourceExpiresAtMs <= completed || (config.ttlMs > 0 && expiresAtMs <= completed)) throw new IdentityError('IDENTITY_UNAVAILABLE');
  config.actor.checkpoint();
  return {
    ...selected,
    current: {
      cacheable: config.ttlMs > 0, personId: proof.personId, sessionId: proof.sessionId,
      tokenId: proof.tokenId, audience: proof.audience, kind: proof.kind,
      ...(proof.grantId ? { grantId: proof.grantId } : {}),
      projectId, accessRevision: row.revision, scopeIds, may, checkedAtMs, expiresAtMs,
    },
  };
}

/** Microtask-batched project access reader scoped to a single platform control invocation. */
export function createProjectAccessBatcher(config: IProjectBatcherConfig): (projectId: string) => Promise<IIdentityRequestCaller | null> {
  let pendingProjects: TPendingProject[] | null = null;

  const flushProjects = async (batch: readonly TPendingProject[]): Promise<void> => {
    try {
      const started = Date.now();
      const selected = await config.identity();
      const { proof } = selected;
      if (proof.expiresAt * 1000 <= started) throw new IdentityError('INVALID_PASS');
      const ids = [...new Set(batch.map((one) => one.projectId))];
      const [{ session, grants: chain }, { results: rows }] = await Promise.all([
        config.currentIdentity.read(proof),
        config.database.prepare(BATCH_PROJECTS_SQL).bind(proof.personId, proof.personId, JSON.stringify(ids)).all<IBatchedProjectRow>(),
      ]);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const fallbackOps = new Map<string, Promise<IResolvedOperations>>();
      const resolved = new Map<string, { readonly ok: true; readonly value: IIdentityRequestCaller | null } | { readonly ok: false; readonly error: unknown }>();
      await Promise.all(ids.map(async (projectId) => {
        try {
          const value = await resolveProjectAccessRow(config, fallbackOps, { projectId, row: byId.get(projectId), selected, session, chain, started });
          resolved.set(projectId, { ok: true, value });
        } catch (error) {
          // safe: per-project error is forwarded to the matching queued caller promise below
          resolved.set(projectId, { ok: false, error });
        }
      }));
      for (const item of batch) {
        const outcome = resolved.get(item.projectId);
        if (!outcome) item.resolve(null);
        else if (outcome.ok) item.resolve(outcome.value);
        else item.reject(outcome.error);
      }
    } catch (error) {
      // safe: batch-wide failure rejects every queued caller promise
      for (const item of batch) item.reject(error);
    }
  };

  return (projectId) => new Promise<IIdentityRequestCaller | null>((resolve, reject) => {
    if (!pendingProjects) {
      pendingProjects = [];
      void Promise.resolve().then(() => {
        const batch = pendingProjects!;
        pendingProjects = null;
        return flushProjects(batch);
      });
    }
    pendingProjects.push({ projectId, resolve, reject });
  });
}
