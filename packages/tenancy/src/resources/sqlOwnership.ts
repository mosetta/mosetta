import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceOwnership, IResourceSeed } from './model';

export interface IResourceOwnershipRow {
  project_id: string; resource_id: string; kind: string; lookup_key: string; incarnation: string;
  scope_id: string | null; access_version: number; state: 'live' | 'tombstone'; active_operation_id: string | null;
}

/** Read-only at runtime; seed is a private operator/import port, never an application capability. */
export class SqlResourceOwnership {
  constructor(private readonly db: ISqlDatabase) {}

  static of(row: IResourceOwnershipRow): IResourceOwnership {
    return { projectId: row.project_id, resourceId: row.resource_id, kind: row.kind, lookupKey: row.lookup_key,
      incarnation: row.incarnation, scopeId: row.scope_id, accessVersion: row.access_version, state: row.state, activeOperationId: row.active_operation_id };
  }

  async read(projectId: string, resourceId: string): Promise<IResourceOwnership | null> {
    const row = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND resource_id = ?').bind(projectId, resourceId).first<IResourceOwnershipRow>();
    return row ? SqlResourceOwnership.of(row) : null;
  }

  async lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null> {
    const row = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\'').bind(projectId, kind, lookupKey).first<IResourceOwnershipRow>();
    return row ? SqlResourceOwnership.of(row) : null;
  }

  async seed(entries: readonly IResourceSeed[]): Promise<void> {
    if (!Array.isArray(entries) || !entries.length || entries.length > 256 || entries.some((one: IResourceSeed) => !one
      || ![one.projectId, one.resourceId, one.kind, one.lookupKey, one.incarnation, one.scopeId].every((text) => AccessPassPolicy.text(text, 512))
      || !Number.isSafeInteger(one.accessVersion) || one.accessVersion < 1)) throw new IdentityError('INVALID_REQUEST');
    try {
      await this.db.batch(entries.map((one: IResourceSeed) => this.db.prepare(
        'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
        + 'SELECT ?, ?, ?, ?, ?, ?, ?, \'live\' WHERE NOT EXISTS (SELECT 1 FROM resource_ownership WHERE '
        + 'project_id = ? AND resource_id = ? AND kind = ? AND lookup_key = ? AND incarnation = ? AND scope_id = ? AND access_version = ? AND state = \'live\')',
      ).bind(one.projectId, one.resourceId, one.kind, one.lookupKey, one.incarnation, one.scopeId, one.accessVersion,
        one.projectId, one.resourceId, one.kind, one.lookupKey, one.incarnation, one.scopeId, one.accessVersion)));
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
