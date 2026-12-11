import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_AUTHORITY_FROM,
  RESOURCE_AUTHORITY_JOINS,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
  RESOURCE_SQL_NOW,
} from './reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from '../identity/sqlSourcePolicies';
import type { IRootSourcePolicySeal } from '../identity/sqlSourcePolicies';

export const PROJECT_MEMORY_KINDS = { notes: 'project-notes', resource: 'project-resource', journal: 'project-journal' } as const;
export interface IProjectMemorySqlCheck extends IResourceAuthorityCheck { readonly sourcePolicy: IRootSourcePolicySeal & { readonly slot: 'content' | 'platform' } }
export interface IProjectMemoryCreateInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly kind: string;
  readonly lookupKey: string;
  readonly scopeId: string;
}

const VALID_KINDS = new Set<string>(Object.values(PROJECT_MEMORY_KINDS));
const MAX_ACCESS_VERSION = 9007199254740991;
const tuple = `r.project_id = json_extract(i.intent, '$.projectId') AND r.resource_id = json_extract(i.intent, '$.resourceId')
 AND r.incarnation = json_extract(i.intent, '$.incarnation') AND r.access_version = json_extract(i.intent, '$.accessVersion')
 AND r.state = 'live' AND r.kind IN ('project-notes','project-resource','project-journal')`;
// Keep the audited fragments intact, with bounded Boolean depth for native SQLite (limit 100).
const fence = ` AND (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD}) AND ${ROOT_SOURCE_POLICY_GUARD}`;
const bindings = (check: IProjectMemorySqlCheck, input: object): unknown[] => [JSON.stringify(check), JSON.stringify(input), '', JSON.stringify(check.proof)];

/** Primary registry only: ownership/scope are never inferred from an internal payload or a legacy name. */
export class SqlProjectMemoryPrimary {
  private readonly ownership: SqlResourceOwnership;

  constructor(private readonly db: ISqlDatabase) {
    this.ownership = new SqlResourceOwnership(db);
  }

  read(projectId: string, resourceId: string): Promise<IResourceOwnership | null> {
    return this.ownership.read(projectId, resourceId);
  }

  lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null> {
    return this.ownership.lookup(projectId, kind, lookupKey);
  }

  async list(projectId: string, kind: string): Promise<readonly IResourceOwnership[]> {
    const rows = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND kind = ? AND state = \'live\' ORDER BY resource_id')
      .bind(projectId, kind).all<IResourceOwnershipRow>();
    return rows.results.map(SqlResourceOwnership.of);
  }

  async listKinds(projectId: string, kinds: readonly string[]): Promise<readonly IResourceOwnership[]> {
    if (kinds.length === 0) return [];
    const rows = await this.db.prepare(
      'SELECT * FROM resource_ownership WHERE project_id = ? AND kind IN (SELECT value FROM json_each(?)) AND state = \'live\' ORDER BY kind, resource_id',
    ).bind(projectId, JSON.stringify(kinds)).all<IResourceOwnershipRow>();
    return rows.results.map(SqlResourceOwnership.of);
  }

  async confirm(ownership: IResourceOwnership, check: IProjectMemorySqlCheck): Promise<boolean> {
    const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT 1 AS allowed ${RESOURCE_AUTHORITY_FROM}
WHERE ${tuple} AND r.kind = json_extract(i.intent, '$.kind') AND r.lookup_key = json_extract(i.intent, '$.lookupKey')
 AND r.scope_id = json_extract(i.intent, '$.scopeId') ${fence}`)
      .bind(...bindings(check, ownership), ...rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy)).first<{ allowed: number }>();
    return result?.allowed === 1;
  }

  /** O(1)-SQL batch confirmation under the exact same live primary fence as single confirm(). */
  async confirmBatch(ownerships: readonly IResourceOwnership[], check: IProjectMemorySqlCheck): Promise<ReadonlySet<string>> {
    const liveCandidates = ownerships.filter((item) => item.state === 'live');
    if (liveCandidates.length === 0) return new Set();
    const allowed = new Set<string>();
    const sql = `${RESOURCE_AUTHORITY_CTE}SELECT r.resource_id
FROM input i, clock t, json_each(i.intent) e
JOIN resource_ownership r
  ON r.project_id = json_extract(e.value, '$.projectId')
 AND r.resource_id = json_extract(e.value, '$.resourceId')
 AND r.incarnation = json_extract(e.value, '$.incarnation')
 AND r.access_version = json_extract(e.value, '$.accessVersion')
 AND r.kind = json_extract(e.value, '$.kind')
 AND r.lookup_key = json_extract(e.value, '$.lookupKey')
 AND r.scope_id = json_extract(e.value, '$.scopeId')
 AND r.state = 'live' AND r.kind IN ('project-notes','project-resource','project-journal')
${RESOURCE_AUTHORITY_JOINS}WHERE 1 = 1 ${fence}`;
    const sourceValues = rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy);
    for (let offset = 0; offset < liveCandidates.length; offset += 200) {
      const chunk = liveCandidates.slice(offset, offset + 200);
      const { results } = await this.db.prepare(sql)
        .bind(...bindings(check, chunk), ...sourceValues)
        .all<{ resource_id: string }>();
      for (const row of results) allowed.add(row.resource_id);
    }
    return allowed;
  }

  /** Single-statement atomic CAS insert of a new project-memory ownership row under the live authority fence. */
  async createDirect(ownership: IProjectMemoryCreateInput, check: IProjectMemorySqlCheck): Promise<boolean> {
    if (!ownership || !VALID_KINDS.has(ownership.kind)
      || ![ownership.projectId, ownership.resourceId, ownership.incarnation, ownership.lookupKey, ownership.scopeId].every((value) => AccessPassPolicy.text(value, 512))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    try {
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}
INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
SELECT p.id, json_extract(i.intent, '$.resourceId'), json_extract(i.intent, '$.kind'),
 json_extract(i.intent, '$.lookupKey'), json_extract(i.intent, '$.incarnation'),
 json_extract(i.intent, '$.scopeId'), 1, 'live'
FROM input i, clock t
JOIN projects p ON p.id = json_extract(i.intent, '$.projectId')
JOIN project_access_versions v ON v.project_id = p.id
JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
WHERE json_extract(i.intent, '$.kind') IN ('project-notes','project-resource','project-journal')
 AND EXISTS (SELECT 1 FROM project_scopes sc WHERE sc.project_id = p.id AND sc.id = json_extract(i.intent, '$.scopeId'))
 AND NOT EXISTS (SELECT 1 FROM resource_ownership existing WHERE existing.project_id = p.id AND existing.resource_id = json_extract(i.intent, '$.resourceId'))
 AND NOT EXISTS (SELECT 1 FROM resource_ownership existing WHERE existing.project_id = p.id AND existing.incarnation = json_extract(i.intent, '$.incarnation'))
 AND NOT EXISTS (SELECT 1 FROM resource_ownership existing WHERE existing.project_id = p.id AND existing.kind = json_extract(i.intent, '$.kind') AND existing.lookup_key = json_extract(i.intent, '$.lookupKey') AND existing.state = 'live')
${fence}`)
        .bind(...bindings(check, ownership), ...rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy)).run();
      return result.meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Single-statement atomic CAS scope move under the live authority fence; bumps access_version by 1. */
  async moveDirect(ownership: IResourceOwnership, newScopeId: string, check: IProjectMemorySqlCheck): Promise<{ readonly ok: true; readonly accessVersion: number } | { readonly ok: false }> {
    if (!ownership || !AccessPassPolicy.text(newScopeId, 512) || !VALID_KINDS.has(ownership.kind)
      || ownership.scopeId === null || ownership.state !== 'live'
      || !Number.isSafeInteger(ownership.accessVersion) || ownership.accessVersion < 1 || ownership.accessVersion >= MAX_ACCESS_VERSION) {
      return { ok: false };
    }
    try {
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}
UPDATE resource_ownership SET scope_id = ?, access_version = access_version + 1
WHERE project_id = ? AND resource_id = ? AND access_version < ${MAX_ACCESS_VERSION}
 AND EXISTS (SELECT 1 FROM project_scopes sc WHERE sc.project_id = resource_ownership.project_id AND sc.id = ?)
 AND resource_id IN (
   SELECT r.resource_id ${RESOURCE_AUTHORITY_FROM}
   WHERE ${tuple} AND r.kind = json_extract(i.intent, '$.kind') AND r.lookup_key = json_extract(i.intent, '$.lookupKey')
    AND r.scope_id = json_extract(i.intent, '$.scopeId') ${fence}
 )`)
        .bind(
          ...bindings(check, ownership),
          newScopeId, ownership.projectId, ownership.resourceId, newScopeId,
          ...rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy),
        ).run();
      return result.meta.changes === 1 ? { ok: true, accessVersion: ownership.accessVersion + 1 } : { ok: false };
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Single-statement atomic CAS tombstone delete under the live authority fence; bumps access_version by 1. */
  async deleteDirect(ownership: IResourceOwnership, check: IProjectMemorySqlCheck): Promise<boolean> {
    if (!ownership || !VALID_KINDS.has(ownership.kind)
      || ownership.scopeId === null || ownership.state !== 'live'
      || !Number.isSafeInteger(ownership.accessVersion) || ownership.accessVersion < 1 || ownership.accessVersion >= MAX_ACCESS_VERSION) {
      return false;
    }
    try {
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}
UPDATE resource_ownership SET scope_id = NULL, state = 'tombstone', access_version = access_version + 1
WHERE project_id = ? AND resource_id = ? AND access_version < ${MAX_ACCESS_VERSION}
 AND resource_id IN (
   SELECT r.resource_id ${RESOURCE_AUTHORITY_FROM}
   WHERE ${tuple} AND r.kind = json_extract(i.intent, '$.kind') AND r.lookup_key = json_extract(i.intent, '$.lookupKey')
    AND r.scope_id = json_extract(i.intent, '$.scopeId') ${fence}
 )`)
        .bind(
          ...bindings(check, ownership),
          ownership.projectId, ownership.resourceId,
          ...rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy),
        ).run();
      return result.meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}

/** New private INTERNAL schema. Existing app tables/R2 notes and resources.seed are never auto-adopted. */
export const PROJECT_MEMORY_MIGRATIONS = [{ name: '0001_root_project_memory', sql: `
CREATE TABLE root_project_memory_documents (
 resource_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('notes','resource','journal')),
 rev INTEGER NOT NULL CHECK(rev >= 1), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
);
CREATE TABLE root_project_memory_receipts (
 operation_id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, incarnation TEXT NOT NULL,
 command_digest TEXT NOT NULL, action TEXT NOT NULL, rev INTEGER NOT NULL
);
CREATE TABLE root_project_memory_assert(required INTEGER NOT NULL);
` }];
export interface IProjectMemoryIoLease { readonly deadlineMs: number; checkpoint(): void }
/** Root-only callback: call immediately before each primitive, after asynchronous preparation. */
export type TProjectMemoryIoGuard = () => Promise<IProjectMemoryIoLease>;
export interface IProjectMemoryStored { readonly rev: number; readonly payload: unknown }
export interface IProjectMemoryWrite {
  readonly operationId: string; readonly commandDigest: string; readonly resourceId: string; readonly incarnation: string;
  readonly kind: 'notes' | 'resource' | 'journal'; readonly action: 'create' | 'save' | 'delete' | 'move';
  readonly expectedRev: number; readonly payload: unknown;
}

/** Root-only domain adapter, fixed to the actual project's private INTERNAL database. No app SQL port. */
export class SqlProjectMemoryRepository {
  constructor(private readonly db: ISqlDatabase) {}

  async read(
    ...args: [resourceId: string, incarnation: string, kind: IProjectMemoryWrite['kind'], guard: TProjectMemoryIoGuard]
  ): Promise<IProjectMemoryStored | null> {
    const [resourceId, incarnation, kind, guard] = args;
    const lease = await guard(); lease.checkpoint();
    const row = await this.db.prepare(`SELECT rev, payload_json FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND ? > ${RESOURCE_SQL_NOW}`)
      .bind(resourceId, incarnation, kind, lease.deadlineMs).first<{ rev: number; payload_json: string }>();
    lease.checkpoint();
    return row ? { rev: row.rev, payload: JSON.parse(row.payload_json) as unknown } : null;
  }

  async readBatch(
    entries: readonly { readonly resourceId: string; readonly incarnation: string; readonly kind: IProjectMemoryWrite['kind'] }[],
    guard: TProjectMemoryIoGuard,
  ): Promise<ReadonlyMap<string, IProjectMemoryStored>> {
    if (entries.length === 0) return new Map();
    const lease = await guard(); lease.checkpoint();
    const out = new Map<string, IProjectMemoryStored>();
    const sql = `SELECT d.resource_id, d.rev, d.payload_json
FROM json_each(?) e
JOIN root_project_memory_documents d
  ON d.resource_id = json_extract(e.value, '$.resourceId')
 AND d.incarnation = json_extract(e.value, '$.incarnation')
 AND d.kind = json_extract(e.value, '$.kind')
WHERE ? > ${RESOURCE_SQL_NOW}`;
    for (let offset = 0; offset < entries.length; offset += 200) {
      const chunk = entries.slice(offset, offset + 200);
      const { results } = await this.db.prepare(sql)
        .bind(JSON.stringify(chunk), lease.deadlineMs)
        .all<{ resource_id: string; rev: number; payload_json: string }>();
      for (const row of results) {
        out.set(row.resource_id, { rev: row.rev, payload: JSON.parse(row.payload_json) as unknown });
      }
    }
    lease.checkpoint();
    return out;
  }

  /** Receipt, CAS and the actual protected write are one INTERNAL transaction, with the SQL clock. */
  async apply(input: IProjectMemoryWrite, guard: TProjectMemoryIoGuard): Promise<number> {
    const lease = await guard(); lease.checkpoint();
    const deadlineMs = lease.deadlineMs;
    const rev = input.action === 'create' || input.action === 'save' ? input.expectedRev + 1 : input.expectedRev;
    const eligible = input.action === 'create'
      ? 'NOT EXISTS (SELECT 1 FROM root_project_memory_documents WHERE resource_id = ?)'
      : 'EXISTS (SELECT 1 FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ?)';
    const expected = input.action === 'create' ? [input.resourceId] : [input.resourceId, input.incarnation, input.kind, input.expectedRev];
    const receipt = this.db.prepare(`INSERT INTO root_project_memory_receipts(operation_id,resource_id,incarnation,command_digest,action,rev)
SELECT ?,?,?,?,?,? WHERE ? > ${RESOURCE_SQL_NOW} AND ${eligible}`)
      .bind(input.operationId, input.resourceId, input.incarnation, input.commandDigest, input.action, rev, deadlineMs, ...expected);
    const gate = `EXISTS (SELECT 1 FROM root_project_memory_receipts WHERE operation_id = ? AND command_digest = ?) AND ? > ${RESOURCE_SQL_NOW}`;
    const mutation = input.action === 'delete'
      ? this.db.prepare(`DELETE FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ? AND ${gate}`)
        .bind(input.resourceId, input.incarnation, input.kind, input.expectedRev, input.operationId, input.commandDigest, deadlineMs)
      : input.action === 'create'
        ? this.db.prepare(`INSERT INTO root_project_memory_documents(resource_id,incarnation,kind,rev,payload_json) SELECT ?,?,?,?,? WHERE ${gate}`)
          .bind(input.resourceId, input.incarnation, input.kind, rev, JSON.stringify(input.payload), input.operationId, input.commandDigest, deadlineMs)
        : this.db.prepare(`UPDATE root_project_memory_documents SET rev = ?, payload_json = ? WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ? AND ${gate}`)
          .bind(rev, JSON.stringify(input.payload), input.resourceId, input.incarnation, input.kind, input.expectedRev, input.operationId, input.commandDigest, deadlineMs);
    const results = await this.db.batch([receipt, mutation,
      this.db.prepare('INSERT INTO root_project_memory_assert(required) SELECT NULL WHERE changes() <> 1')]);
    lease.checkpoint();
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return rev;
  }
}
