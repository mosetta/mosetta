import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IProjectCatalogueWitness } from '@mosetta/identity';
import type { IOperationDefinition } from '@mosetta/identity/authorization';
import type { IProjectRecord, TProjectMode, TProjectStatus } from '../model';
import type { ISqlDatabase } from '../sql';
import { EXTERNAL_HOSTS_SQL, SqlRegistryMappers } from '../sql/mappers';
import { RESOURCE_CLOCK_SKEW_MS, RESOURCE_SQL_NOW } from './reserveSql';

interface ISourceRow {
  id: string; subdomain: string; namespace: string | null; status: TProjectStatus; ready: number; retired: number; mode: TProjectMode; storage_bucket: string | null;
  storage_prefix: string; created_at: string; public_origin: string | null; disabled_distributions: string | null; attachments: string;
  source_key: string | null; source_generation: number | null; revision: number | null; external_tile_hosts_json: string | null;
}
interface ICatalogueRow {
  source_key: string; source_generation: number; revision: number; operations_hash: string; operations_json: string; checked_at_ms: number; expires_at_ms: number;
}
export interface IResourceCatalogueSource {
  readonly project: IProjectRecord;
  readonly sourceKey: string | null;
  readonly sourceGeneration: number;
  readonly revision: number;
}
export type TResourceCatalogueLookup
  = | { readonly kind: 'missing' }
    | { readonly kind: 'uncatalogued'; readonly project: IProjectRecord }
    | { readonly kind: 'found'; readonly source: IResourceCatalogueSource };
export interface IMaterializedResourceCatalogue {
  readonly witness: IProjectCatalogueWitness;
  readonly operations: readonly IOperationDefinition[];
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/** Primary materialized authority; only trusted Root code may bind a provider/source configuration. */
export class SqlProjectResourceCatalogues {
  static readonly sourceStatement = 'SELECT p.*, '
    + 'EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id = p.id) AS retired, '
    + 'c.source_key, c.source_generation, c.revision, '
    + '(SELECT json_group_array(json_object(\'brand\', brand, \'served\', served_by, \'owner\', owner_subdomain)) FROM '
    + '(SELECT a.brand, a.served_by, owner.subdomain AS owner_subdomain FROM palette_attachments a '
    + 'LEFT JOIN tile_palettes tp ON tp.brand = a.brand LEFT JOIN projects owner ON owner.id = tp.project_id '
    + `WHERE a.project_id = p.id ORDER BY a.attached_at, a.brand)) AS attachments, ${EXTERNAL_HOSTS_SQL} `
    + 'FROM projects p LEFT JOIN project_resource_catalogues c ON c.project_id = p.id WHERE p.id = ?';

  static readonly currentStatement = `WITH clock(now_ms) AS (SELECT ${RESOURCE_SQL_NOW})
      SELECT c.source_key, c.source_generation, c.revision, c.operations_hash, c.operations_json,
        MIN(?, t.now_ms) AS checked_at_ms, MIN(?, c.expires_at_ms) AS expires_at_ms
      FROM project_resource_catalogues c JOIN projects p ON p.id=c.project_id CROSS JOIN clock t
      WHERE c.project_id=? AND p.status='active' AND c.source_key=? AND c.source_generation=?
        AND c.revision=? AND c.operations_hash=? AND c.operations_json=?
        AND c.checked_at_ms IS NOT NULL AND c.expires_at_ms > t.now_ms + ? AND c.expires_at_ms >= ?
        AND ? <= t.now_ms + ${RESOURCE_CLOCK_SKEW_MS} AND ? > t.now_ms
        AND NOT EXISTS (SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed')`;

  constructor(private readonly db: ISqlDatabase, private readonly primaryReadLease = false) {}

  /** Looks up the project and its materialized catalogue row in one query, distinguishing missing projects from uncatalogued ones. */
  async lookupSource(projectId: string): Promise<TResourceCatalogueLookup> {
    const row = await this.db.prepare(SqlProjectResourceCatalogues.sourceStatement).bind(projectId).first<ISourceRow>();
    if (!row) return { kind: 'missing' };
    const disabled = row.disabled_distributions === null ? [] : JSON.parse(row.disabled_distributions) as unknown;
    const attached = JSON.parse(row.attachments) as { brand: string; served: string | null; owner?: string | null }[];
    if (!Array.isArray(disabled) || !disabled.every((one: unknown) => typeof one === 'string') || !Array.isArray(attached)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const paletteOwners: Record<string, string> = {};
    for (const one of attached) {
      if (one.owner) paletteOwners[one.brand] = one.owner;
    }
    const externalTileHosts = SqlRegistryMappers.externalTileHostsOf(row.external_tile_hosts_json);
    const project: IProjectRecord = {
      id: row.id, subdomain: row.subdomain, namespace: row.namespace ?? row.subdomain, status: row.status,
      ready: row.ready === 1, retired: row.retired === 1, mode: row.mode,
      storage: { bucket: row.storage_bucket, prefix: row.storage_prefix }, createdAt: row.created_at, publicOrigin: row.public_origin,
      disabledDistributions: disabled, palettes: attached.map((one) => one.brand), servedPalettes: attached.filter((one) => one.served !== null).map((one) => one.brand),
      ...(Object.keys(paletteOwners).length > 0 ? { paletteOwners } : {}),
      ...(externalTileHosts.length > 0 ? { externalTileHosts } : {}),
    };
    if (row.source_generation === null || row.revision === null) return { kind: 'uncatalogued', project };
    return { kind: 'found', source: { project, sourceKey: row.source_key, sourceGeneration: row.source_generation, revision: row.revision } };
  }

  async source(projectId: string): Promise<IResourceCatalogueSource> {
    const lookup = await this.lookupSource(projectId);
    if (lookup.kind !== 'found') throw new IdentityError('IDENTITY_UNAVAILABLE');
    return lookup.source;
  }

  /** Operator/deployment configuration only. A stale invocation cannot replace this key on refresh. */
  async bindSource(projectId: string, generation: number, sourceKey: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(sourceKey) || !Number.isSafeInteger(generation) || generation < 1) throw new IdentityError('INVALID_REQUEST');
    const result = await this.db.prepare('UPDATE project_resource_catalogues SET source_key = ?, source_generation = source_generation + 1, '
      + 'operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = ? AND source_generation = ?')
      .bind(sourceKey, projectId, generation).run();
    return result.meta.changes === 1;
  }

  /** Source producers invalidate before changing permission-defining configuration or catalogues. */
  async invalidate(projectId: string, generation: number): Promise<boolean> {
    const result = await this.db.prepare('UPDATE project_resource_catalogues SET source_generation = source_generation + 1, '
      + 'operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = ? AND source_generation = ?')
      .bind(projectId, generation).run();
    return result.meta.changes === 1;
  }

  // A fresh external catalogue is still required. Only a strong primary read can
  // validate its stored witness. During any pending publication let the original
  // guarded UPDATE advance checked_at_ms for independent projects, or deny access.
  private async unchanged(
    source: IResourceCatalogueSource,
    input: { hash: string; operationsJson: string; checkedAtMs: number; expiresAtMs: number },
  ): Promise<ICatalogueRow | null> {
    const { hash, operationsJson, checkedAtMs, expiresAtMs } = input;
    const margin = Math.ceil((expiresAtMs - checkedAtMs) / 2);
    return this.db.prepare(SqlProjectResourceCatalogues.currentStatement)
      .bind(checkedAtMs, expiresAtMs, source.project.id, source.sourceKey, source.sourceGeneration,
        source.revision, hash, operationsJson, margin, checkedAtMs + margin, checkedAtMs, expiresAtMs)
      .first<ICatalogueRow>();
  }

  async materialize(
    ...args: [source: IResourceCatalogueSource, expectedSourceKey: string, operations: readonly IOperationDefinition[], checkedAtMs: number, expiresAtMs: number]
  ): Promise<IMaterializedResourceCatalogue> {
    const [source, expectedSourceKey, operations, checkedAtMs, expiresAtMs] = args;
    if (source.sourceKey !== expectedSourceKey || source.project.status !== 'active'
      || ![checkedAtMs, expiresAtMs].every((one) => Number.isSafeInteger(one) && one >= 0) || expiresAtMs <= checkedAtMs) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const canonical = ProjectCataloguePolicy.operations(operations);
    const hash = await ProjectCataloguePolicy.digest(expectedSourceKey, canonical);
    const operationsJson = JSON.stringify(canonical);
    const existing = this.primaryReadLease
      ? await this.unchanged(source, { hash, operationsJson, checkedAtMs, expiresAtMs })
      : null;
    const row = existing ?? await this.db.prepare('UPDATE project_resource_catalogues SET revision = revision + CASE WHEN operations_hash IS ? THEN 0 ELSE 1 END, '
      + `operations_hash = ?, operations_json = ?, checked_at_ms = MIN(?, ${RESOURCE_SQL_NOW}), expires_at_ms = ? `
      + 'WHERE project_id = ? AND source_generation = ? AND (revision = ? OR operations_hash IS ?) AND source_key = ? '
      + `AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND ((transition.brand IS NULL AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_independent plan WHERE plan.project_id=project_resource_catalogues.project_id AND plan.operation_id=transition.operation_id AND project_resource_catalogues.operations_hash=? AND ?>=plan.prepared_at_ms)) OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=project_resource_catalogues.project_id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=project_resource_catalogues.project_id AND attachment.brand=transition.brand))) AND ? <= ${RESOURCE_SQL_NOW} + 5000 AND ? > ${RESOURCE_SQL_NOW} AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id AND p.status = 'active') `
      + 'RETURNING source_key, source_generation, revision, operations_hash, operations_json, checked_at_ms, expires_at_ms')
      .bind(hash, hash, operationsJson, checkedAtMs, expiresAtMs, source.project.id, source.sourceGeneration, source.revision, hash, expectedSourceKey, hash, checkedAtMs, checkedAtMs, expiresAtMs)
      .first<ICatalogueRow>();
    if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { witness: ProjectCataloguePolicy.witness({ sourceKey: row.source_key, sourceGeneration: row.source_generation, revision: row.revision, hash: row.operations_hash }),
      operations: ProjectCataloguePolicy.operations(JSON.parse(row.operations_json) as IOperationDefinition[]), checkedAtMs: row.checked_at_ms, expiresAtMs: row.expires_at_ms };
  }
}
