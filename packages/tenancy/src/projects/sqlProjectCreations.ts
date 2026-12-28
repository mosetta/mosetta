import { MEDIA_BINDING_COLUMNS, mediaBindingValues, mediaStorageFingerprint } from '../resources/sqlMediaStorageBindings';
import { IdentityError } from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import type { ISqlDatabase } from '../sql';
import {
  PLATFORM_INTERACTIVE_GUARD,
  PLATFORM_SITE_CREATE_GUARD,
  platformInteractiveValues,
  platformSiteCreateValues,
} from '../identity/sqlPlatformGuard';
import type { IPlatformInteractiveActor, TPlatformIo } from '../identity/sqlPlatformGuard';
import { RESOURCE_SQL_NOW } from '../resources/reserveSql';
import { SqlResourceReconciler } from '../resources/sqlReconciler';
import { TEMPLATE_SOURCE_GUARD, templateSourceValues } from './sqlTemplateSources';
import type { IProjectCreationResource, IProjectCreationIntent, IProjectCreationReceipt, TProjectCreationAllocation } from './model';

export interface IProjectCreationPorts {
  authorize(): Promise<IPlatformInteractiveActor>;
  readonly io: TPlatformIo;
}
export interface ISqlProjectCreationsOptions {
  /** Allows a root `program` grant carrying `platform:account` / `site.create` in addition to browser sessions. */
  readonly allowProgramSiteCreate?: boolean;
}
interface ICreationRow {
  id: string; request_id: string; person_id: string; project_id: string; request_digest: string; project_json: string;
  state: 'running' | 'uncertain' | 'completed'; completed_at_ms: number | null;
  project_status: import('../model').TProjectStatus | null; project_ready: number | null; project_retired: number;
}
interface IHandle { readonly intent: IProjectCreationIntent; readonly actor: IPlatformInteractiveActor; readonly nonce: string; stopped: boolean; sequence: number }

/** Pending creation receipts hold quota even if an Owner grant is later revoked, until abandoned as deleted. */
const QUOTA_COUNT = `(WITH RECURSIVE held(project_id,role_id) AS (
 SELECT project_id,role_id FROM grants WHERE user_id=? UNION
 SELECT h.project_id,j.value FROM held h JOIN project_roles r ON r.project_id=h.project_id AND r.id=h.role_id JOIN json_each(r.includes) j
), owners AS (SELECT DISTINCT h.project_id FROM held h JOIN projects p ON p.id=h.project_id JOIN project_roles r ON r.project_id=h.project_id AND r.id=h.role_id
 JOIN json_each(r.allowances) a WHERE p.status<>'deleted' AND NOT EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=h.project_id) AND json_extract(a.value,'$.permission')='*' AND json_extract(a.value,'$.scopeId')='*'),
 charged AS (SELECT project_id FROM owners UNION SELECT c.project_id FROM project_creations c JOIN projects p ON p.id=c.project_id WHERE c.person_id=? AND c.state<>'completed' AND p.status<>'deleted')
 SELECT COUNT(*) FROM charged)`;

/** One private event owns the creation. A nonce or JSON receipt can never reconstruct a handle. */
export class SqlProjectCreations {
  readonly #handles = new WeakMap<object, IHandle>();

  readonly #allowProgramSiteCreate: boolean;

  constructor(private readonly db: ISqlDatabase, private readonly ports: IProjectCreationPorts, options?: ISqlProjectCreationsOptions) {
    this.#allowProgramSiteCreate = options?.allowProgramSiteCreate === true;
  }

  private get actorGuardSql(): string {
    return this.#allowProgramSiteCreate ? PLATFORM_SITE_CREATE_GUARD : PLATFORM_INTERACTIVE_GUARD;
  }

  private actorGuardValues(actor: IPlatformInteractiveActor): readonly unknown[] {
    return this.#allowProgramSiteCreate ? platformSiteCreateValues(actor) : platformInteractiveValues(actor);
  }

  private async actor(): Promise<IPlatformInteractiveActor> {
    const actor = await this.ports.authorize(); this.actorGuardValues(actor); return actor;
  }

  private context(handle: object): IHandle {
    const context = this.#handles.get(handle); if (!context || context.stopped) throw new IdentityError('INVALID_PASS'); return context;
  }

  private deadline(context: IHandle): void {
    if (context.actor.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
  }

  private async same(context: IHandle): Promise<void> {
    const actor = await this.actor(); if (JSON.stringify(actor) !== JSON.stringify(context.actor)) throw new IdentityError('FORBIDDEN'); this.deadline(context);
  }

  async inspect(requestId: string): Promise<IProjectCreationReceipt | null> {
    const actor = await this.actor();
    const row = await this.db.prepare(`SELECT c.*, p.status AS project_status, p.ready AS project_ready,
      EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=c.project_id) AS project_retired
      FROM project_creations c LEFT JOIN projects p ON p.id=c.project_id
      WHERE c.person_id=? AND c.request_id=? AND ${this.actorGuardSql}`)
      .bind(actor.proof.personId, requestId, ...this.actorGuardValues(actor)).first<ICreationRow>();
    if (!row) return null;
    // Historical self receipt must not disclose later owners' changed storage/palettes/namespaces.
    const project = row.project_status !== null ? { ...JSON.parse(row.project_json) as import('../model').IProjectRecord, status: row.project_status, ready: row.project_ready === 1, retired: row.project_retired === 1 } : null;
    return { id: row.id, requestId: row.request_id, personId: row.person_id, projectId: row.project_id, requestDigest: row.request_digest, state: row.state, project, completedAtMs: row.completed_at_ms };
  }

  async quota(newcomerLimit: number): Promise<{ owned: number; limit: number }> {
    const actor = await this.actor();
    await new SqlResourceReconciler(this.db).abandonStaleCreations({ personId: actor.proof.personId }).catch(() => 0);
    const row = await this.db.prepare(`SELECT ${QUOTA_COUNT} AS owned,COALESCE(project_limit,?) AS quota FROM users WHERE id=? AND ${this.actorGuardSql}`)
      .bind(actor.proof.personId, actor.proof.personId, newcomerLimit, actor.proof.personId, ...this.actorGuardValues(actor)).first<{ owned: number; quota: number }>();
    if (!row) throw new IdentityError('INVALID_PASS'); return { owned: row.owned, limit: row.quota };
  }

  async allocate(intent: IProjectCreationIntent): Promise<TProjectCreationAllocation> {
    intent = structuredClone(intent);
    if (!intent.mediaBinding || intent.mediaBinding.projectId !== intent.project.id || intent.mediaBinding.privatePrefix !== intent.project.storage.prefix || await mediaStorageFingerprint(intent.mediaBinding) !== intent.mediaBinding.physicalFingerprint) throw new IdentityError('INVALID_CONFIG');
    const actor = await this.actor();
    await new SqlResourceReconciler(this.db).abandonStaleCreations({ personId: actor.proof.personId }).catch(() => 0);
    const nonce = crypto.randomUUID(); const p = intent.project;
    const own = 'EXISTS(SELECT 1 FROM project_creations c WHERE c.id=? AND c.nonce=? AND c.state=\'running\')';
    const ownerRole = { projectId: p.id, id: 'owner', title: 'Owner', allowances: [{ permission: '*', scopeId: '*' }], includes: [] };
    const actorSql = this.actorGuardSql; const actorVals = this.actorGuardValues(actor);
    const guard = `${actorSql} AND ${TEMPLATE_SOURCE_GUARD}
      AND ${QUOTA_COUNT}<COALESCE((SELECT project_limit FROM users WHERE id=?),?)
      AND NOT EXISTS(SELECT 1 FROM projects WHERE subdomain=? OR namespace=?)
      AND NOT EXISTS(SELECT 1 FROM project_retirements WHERE subdomain=?)`;
    const ownValues = [intent.id, nonce];
    try {
      const result = await this.db.batch([
        this.db.prepare(`INSERT INTO project_creations(id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,state,created_at_ms)
          SELECT ?,?,?,?,?,?,?,?,?,?,2,?,?,?,'running',${RESOURCE_SQL_NOW} WHERE ${guard} ON CONFLICT(person_id,request_id) DO NOTHING`)
          .bind(intent.id, intent.requestId, actor.proof.personId, p.id, intent.template.source.project.id, intent.requestDigest, JSON.stringify(intent.request), JSON.stringify(p), JSON.stringify(intent.template), intent.sourceKey,
            JSON.stringify(actor.proof), JSON.stringify(actor.sourcePolicy), nonce, ...actorVals, ...templateSourceValues(intent.template), actor.proof.personId, actor.proof.personId, actor.proof.personId, intent.newcomerLimit, p.subdomain, p.namespace, p.subdomain),
        this.db.prepare(`INSERT INTO projects(id,subdomain,namespace,status,ready,mode,storage_bucket,storage_prefix,created_at) SELECT ?,?,?,'active',0,'shared',?,?,? WHERE ${own}`)
          .bind(p.id, p.subdomain, p.namespace, p.storage.bucket, p.storage.prefix, p.createdAt, ...ownValues),
        this.db.prepare(`INSERT INTO project_runtime_contexts(project_id,policy) SELECT ?,'isolated' WHERE ${own}`).bind(p.id, ...ownValues),
        this.db.prepare(`INSERT INTO project_scopes(project_id,id,title,title_key,description,revision,created_at) SELECT ?,'common','Common','common','',1,? WHERE ${own}`)
          .bind(p.id, p.createdAt, ...ownValues),
        this.db.prepare(`INSERT INTO project_access_versions(project_id,revision) SELECT ?,1 WHERE ${own}`).bind(p.id, ...ownValues),
        this.db.prepare(`INSERT INTO project_roles(project_id,id,title,allowances,includes) SELECT ?,'owner','Owner',?,'[]' WHERE ${own}`)
          .bind(p.id, JSON.stringify(ownerRole.allowances), ...ownValues),
        this.db.prepare(`INSERT INTO grants(project_id,user_id,role_id) SELECT ?,?,'owner' WHERE ${own}`).bind(p.id, actor.proof.personId, ...ownValues),
        this.db.prepare(`INSERT INTO palette_attachments(project_id,brand,attached_at,served_by)
          SELECT ?,src.brand,?,src.served_by FROM (
            SELECT a.brand, a.served_by FROM palette_attachments a WHERE a.project_id=?
            UNION SELECT t.brand, NULL FROM tile_palettes t WHERE t.brand='@mosetta/media-library'
              AND NOT EXISTS(SELECT 1 FROM palette_attachments a WHERE a.project_id=? AND a.brand=t.brand)
          ) src WHERE ${own}`)
          .bind(p.id, p.createdAt, intent.template.source.project.id, intent.template.source.project.id, ...ownValues),
        this.db.prepare(`UPDATE project_resource_catalogues SET source_key=?,source_generation=2 WHERE project_id=? AND source_key IS NULL AND source_generation>=1 AND ${own}`)
          .bind(intent.sourceKey, p.id, ...ownValues),
        this.db.prepare(`INSERT INTO project_media_storage_bindings(${MEDIA_BINDING_COLUMNS},created_at_ms) SELECT ?,?,?,?,?,?,?,?,?,?,${RESOURCE_SQL_NOW} WHERE ${own}`)
          .bind(...mediaBindingValues(intent.mediaBinding), ...ownValues),
        // A time/source loss at the final statement rolls back every allocation row and grant.
        this.db.prepare(`INSERT INTO project_creation_steps(creation_id,step_id,nonce,request_digest,state)
          SELECT NULL,NULL,NULL,NULL,'claimed' WHERE ${own} AND NOT (${actorSql} AND ${TEMPLATE_SOURCE_GUARD}
          AND EXISTS(SELECT 1 FROM projects p JOIN project_resource_catalogues s ON s.project_id=p.id WHERE p.id=? AND p.ready=0 AND p.status='active' AND s.source_key=? AND s.source_generation=2)
          AND EXISTS(SELECT 1 FROM project_media_storage_bindings WHERE project_id=? AND binding_id=? AND physical_fingerprint=?)
          AND EXISTS(SELECT 1 FROM project_scopes WHERE project_id=? AND id='common')
          AND EXISTS(SELECT 1 FROM grants WHERE project_id=? AND user_id=? AND role_id='owner')
          AND ${QUOTA_COUNT}<=COALESCE((SELECT project_limit FROM users WHERE id=?),?))`)
          .bind(...ownValues, ...actorVals, ...templateSourceValues(intent.template), p.id, intent.sourceKey, p.id, intent.mediaBinding.bindingId, intent.mediaBinding.physicalFingerprint, p.id, p.id, actor.proof.personId, actor.proof.personId, actor.proof.personId, actor.proof.personId, intent.newcomerLimit),
      ]);
      if (result[0].meta.changes !== 1) {
        if (await this.inspect(intent.requestId)) return { ok: false, code: 'REQUEST_EXISTS' };
        const quota = await this.quota(intent.newcomerLimit); if (quota.owned >= quota.limit) return { ok: false, code: 'LIMIT_REACHED' };
        const occupied = await this.db.prepare('SELECT id FROM projects WHERE subdomain=? OR namespace=? UNION SELECT project_id FROM project_retirements WHERE subdomain=?')
          .bind(p.subdomain, p.namespace, p.subdomain).first();
        return { ok: false, code: occupied ? 'SUBDOMAIN_TAKEN' : 'TEMPLATE_CHANGED' };
      }
      const handle = Object.freeze({}); this.#handles.set(handle, { intent, actor: structuredClone(actor), nonce, stopped: false, sequence: 0 }); return { ok: true, handle };
    } catch (error) {
      // Never repeat an unknown COMMIT. A committed running row has no transferable executor.
      try {
        await this.db.prepare('UPDATE project_creations SET state=\'uncertain\' WHERE id=? AND nonce=? AND state=\'running\'').bind(intent.id, nonce).run();
      } catch {
        // safe: a running held row still cannot be reclaimed
      }
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private gate(context: IHandle, options: {
    readonly ready?: number;
    readonly state?: 'running' | 'completed';
    readonly resource?: IProjectCreationResource;
  } = {}): { sql: string; values: readonly unknown[] } {
    const { ready = 0, state = 'running', resource } = options;
    const p = context.intent.project;
    return { sql: `${this.actorGuardSql} AND ${TEMPLATE_SOURCE_GUARD}
      AND EXISTS(SELECT 1 FROM project_creations c JOIN projects p ON p.id=c.project_id JOIN project_resource_catalogues s ON s.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
      WHERE c.id=? AND c.nonce=? AND c.state='${state}' AND p.status='active' AND p.ready=${ready} AND p.namespace=? AND p.storage_prefix=? AND p.storage_bucket IS ?
      AND s.source_key=? AND s.source_generation=2 AND v.revision=1
      AND EXISTS(SELECT 1 FROM grants g WHERE g.project_id=p.id AND g.user_id=c.person_id AND g.role_id='owner'))${resource ? ' AND EXISTS(SELECT 1 FROM resource_ownership r WHERE r.project_id=? AND r.resource_id=? AND r.incarnation=? AND r.access_version=? AND r.kind=? AND r.lookup_key=? AND r.scope_id=\'common\' AND r.state=\'live\')' : ''}`,
    values: [...this.actorGuardValues(context.actor), ...templateSourceValues(context.intent.template), context.intent.id, context.nonce, p.namespace, p.storage.prefix, p.storage.bucket, context.intent.sourceKey, ...(resource ? [p.id, resource.resourceId, resource.incarnation, resource.accessVersion, resource.kind, resource.lookupKey] : [])] };
  }

  async step<T>(
    ...args: [handle: object, description: string, digest: string, use: () => Promise<T>, receipt?: (value: T) => unknown, resource?: IProjectCreationResource]
  ): Promise<T> {
    const [handle, description, digest, use, receipt = () => null, resource] = args;
    const context = this.context(handle);
    if (++context.sequence > 8192) throw new IdentityError('INVALID_REQUEST');
    const id = String(context.sequence) + ':' + description; const nonce = crypto.randomUUID(); const gate = this.gate(context, { ready: 0, state: 'running', resource });
    try {
      this.deadline(context);
      const claimed = await this.db.prepare(`INSERT INTO project_creation_steps(creation_id,step_id,nonce,request_digest,state) SELECT ?,?,?,?,'claimed' WHERE ${gate.sql}`)
        .bind(context.intent.id, id, nonce, digest, ...gate.values).run();
      if (claimed.meta.changes !== 1) {
        await this.same(context);
        throw new IdentityError('FORBIDDEN');
      }
      this.deadline(context);
      const value = await use();
      this.deadline(context);
      const done = await this.db.prepare(`UPDATE project_creation_steps SET state='completed',result_json=? WHERE creation_id=? AND step_id=? AND nonce=? AND state='claimed' AND ${gate.sql}`)
        .bind(JSON.stringify(receipt(value)), context.intent.id, id, nonce, ...gate.values).run();
      if (done.meta.changes !== 1) {
        await this.same(context);
        throw new IdentityError('FORBIDDEN');
      }
      return value;
    } catch (error) {
      await this.uncertain(handle); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async sealTemplate(handle: object, manifest: unknown, digest: string): Promise<void> {
    const context = this.context(handle); this.deadline(context); const gate = this.gate(context);
    const result = await this.db.prepare(`UPDATE project_creations SET template_manifest_json=?,template_digest=? WHERE id=? AND nonce=? AND template_digest IS NULL AND ${gate.sql}`)
      .bind(JSON.stringify(manifest), digest, context.intent.id, context.nonce, ...gate.values).run();
    if (result.meta.changes !== 1) {
      await this.same(context);
      throw new IdentityError('FORBIDDEN');
    }
  }

  private static normalizeProgramAllowances(projectId: string, grantId: string | undefined, programAllowances: readonly IProjectAllowance[] | undefined): string {
    if (!grantId || !programAllowances?.length) throw new IdentityError('INVALID_CONFIG');
    const seen = new Set<string>();
    const unique: IProjectAllowance[] = [];
    for (const one of programAllowances) {
      if (!one || one.projectId !== projectId || !one.permission || one.permission === '*' || one.permission === 'site.remove' || !one.scopeId) {
        throw new IdentityError('INVALID_CONFIG');
      }
      const key = JSON.stringify([one.projectId, one.permission, one.scopeId]);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ projectId: one.projectId, permission: one.permission, scopeId: one.scopeId });
    }
    if (!unique.length) throw new IdentityError('INVALID_CONFIG');
    return JSON.stringify(unique);
  }

  async complete(handle: object, programAllowances?: readonly IProjectAllowance[]): Promise<void> {
    const context = this.context(handle); this.deadline(context); const p = context.intent.project;
    const finished = (ready: number, state: 'running' | 'completed') => {
      const gate = this.gate(context, { ready, state });
      return { sql: `${gate.sql} AND EXISTS(SELECT 1 FROM project_creations WHERE id=? AND template_digest IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM project_creation_steps WHERE creation_id=? AND state<>'completed')
        AND ${QUOTA_COUNT}<=COALESCE((SELECT project_limit FROM users WHERE id=?),?)`,
      values: [...gate.values, context.intent.id, context.intent.id, context.actor.proof.personId, context.actor.proof.personId, context.actor.proof.personId, context.intent.newcomerLimit] };
    };
    const before = finished(0, 'running'), after = finished(1, 'running'), committed = finished(1, 'completed');
    const isProgram = context.actor.proof.kind === 'program';
    const normalizedProgramJson = isProgram
      ? SqlProjectCreations.normalizeProgramAllowances(p.id, context.actor.proof.grantId, programAllowances)
      : null;
    try {
      const statements = [
        this.db.prepare(`UPDATE projects SET ready=1 WHERE id=? AND ${before.sql}`).bind(p.id, ...before.values),
        this.db.prepare(`UPDATE project_creations SET state='completed',completed_at_ms=${RESOURCE_SQL_NOW},result_json=? WHERE id=? AND nonce=? AND ${after.sql}`)
          .bind(JSON.stringify({ projectId: p.id }), context.intent.id, context.nonce, ...after.values),
      ];
      if (isProgram && normalizedProgramJson && context.actor.proof.grantId) {
        // Atomically extend the creating root program grant's ceiling with the new project's initial allowances (excluding site.remove).
        statements.push(
          this.db.prepare(`UPDATE identity_grants
            SET ceiling = (
              SELECT json_group_array(json(value)) FROM (
                SELECT value FROM json_each(identity_grants.ceiling)
                UNION
                SELECT value FROM json_each(?)
              )
            )
            WHERE id=? AND person_id=? AND session_id=? AND kind='program' AND parent_id IS NULL AND revoked_at IS NULL
            AND (json_array_length(identity_grants.ceiling) + json_array_length(?)) <= 4096
            AND NOT EXISTS (SELECT 1 FROM json_each(identity_grants.ceiling) existing WHERE json_extract(existing.value, '$.projectId') = ?)
            AND ${committed.sql}`)
            .bind(normalizedProgramJson, context.actor.proof.grantId, context.actor.proof.personId, context.actor.proof.sessionId, normalizedProgramJson, p.id, ...committed.values),
        );
      }
      statements.push(
        isProgram && context.actor.proof.grantId
          ? this.db.prepare(`INSERT INTO project_creation_steps(creation_id,step_id,nonce,request_digest,state)
              SELECT NULL,NULL,NULL,NULL,'claimed' WHERE NOT (${committed.sql}
              AND EXISTS (SELECT 1 FROM identity_grants g WHERE g.id=? AND g.revoked_at IS NULL
                AND EXISTS (SELECT 1 FROM json_each(g.ceiling) e WHERE json_extract(e.value, '$.projectId') = ?)))`)
            .bind(...committed.values, context.actor.proof.grantId, p.id)
          : this.db.prepare(`INSERT INTO project_creation_steps(creation_id,step_id,nonce,request_digest,state) SELECT NULL,NULL,NULL,NULL,'claimed' WHERE NOT (${committed.sql})`)
            .bind(...committed.values),
      );
      await this.db.batch(statements);
      context.stopped = true;
    } catch (error) {
      await this.uncertain(handle); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async uncertain(handle: object): Promise<void> {
    const context = this.#handles.get(handle); if (!context) return; context.stopped = true;
    try {
      await this.db.prepare('UPDATE project_creations SET state=\'uncertain\' WHERE id=? AND nonce=? AND state=\'running\'').bind(context.intent.id, context.nonce).run();
    } catch {
      // safe: retained running claims never become an invitation to retry
    }
  }
}
