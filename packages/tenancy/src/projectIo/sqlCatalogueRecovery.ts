import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW } from '../resources/reserveSql';
import { preCatalogueSettlePredicate } from '../resources/sqlReconciler';

export interface IRecoverableCatalogue {
  project_id: string; target_name: string; source_key: string; source_generation: number; provider_generation: string;
  state: string; operation_state: string; digest: string | null; public_hash: string | null; private_hash: string | null;
}

export interface IPreCatalogueOperation {
  readonly operation_id: string;
  readonly project_id: string;
  readonly target_name: string;
  readonly state: string;
  readonly credential_end_ms: number;
}

type TIndexHashes = { public: string; private: string };

const AFFECTED_PROJECTS_CURRENT = `AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a LEFT JOIN project_resource_catalogues r USING(project_id)
 LEFT JOIN projects p ON p.id=a.project_id WHERE a.operation_id=c.operation_id AND
 (p.status IS NOT 'active' OR r.source_key IS NOT a.source_key OR r.source_generation IS NOT a.next_generation))`;

// SqlProjectIo persists a four-element tuple. Also check the named form previously accepted by recovery.
const SOURCE_PIN_CURRENT = `AND (o.source_policy IS NULL OR EXISTS(
 SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin USING(deployment_id)
 WHERE d.enabled=1 AND pin.enabled=1 AND (
   (json_type(o.source_policy)='array' AND json_array_length(o.source_policy)=4
    AND pin.slot=json_extract(o.source_policy,'$[0]') AND d.deployment_id=json_extract(o.source_policy,'$[1]')
    AND d.revision=json_extract(o.source_policy,'$[2]') AND pin.pin_id=json_extract(o.source_policy,'$[3]'))
   OR (json_type(o.source_policy)='object'
    AND pin.slot=json_extract(o.source_policy,'$.slot') AND d.deployment_id=json_extract(o.source_policy,'$.deploymentId')
    AND d.revision=json_extract(o.source_policy,'$.revision') AND pin.pin_id=json_extract(o.source_policy,'$.pinId'))
 )))`;

// Old leases must have elapsed. Only unresolved root-index writes described by this exact plan can be settled.
const READY = `FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
JOIN project_io_catalogue_plans plan USING(operation_id)
WHERE c.operation_id=? AND plan.digest=? AND c.state IN ('uncertain','pending') AND o.state IN ('uncertain','active')
AND c.deadline_ms<=${RESOURCE_SQL_NOW} AND o.permission='code.release'
AND NOT EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=c.operation_id AND s.state<>'confirmed' AND NOT EXISTS(
 SELECT 1 FROM project_io_catalogue_index_steps k WHERE k.operation_id=s.operation_id AND k.step_id=s.step_id
 AND k.body_hash=CASE k.side WHEN 'public' THEN plan.public_hash ELSE plan.private_hash END)
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_traces audit WHERE audit.operation_id=s.operation_id AND audit.step_id=s.step_id))
${AFFECTED_PROJECTS_CURRENT}
${SOURCE_PIN_CURRENT}`;

// The compatibility path can close a journal only when both index PUTs are already proven.
const CONFIRMED_LEGACY_INDEXES = `FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
JOIN project_io_catalogue_index_steps pub ON pub.operation_id=c.operation_id AND pub.side='public'
JOIN project_io_steps pub_step ON pub_step.operation_id=pub.operation_id AND pub_step.step_id=pub.step_id
JOIN project_io_catalogue_index_steps priv ON priv.operation_id=c.operation_id AND priv.side='private'
JOIN project_io_steps priv_step ON priv_step.operation_id=priv.operation_id AND priv_step.step_id=priv.step_id
WHERE c.operation_id=? AND c.state IN ('uncertain','pending') AND o.state IN ('uncertain','active')
AND c.deadline_ms<=${RESOURCE_SQL_NOW} AND o.permission='code.release'
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_plans plan WHERE plan.operation_id=c.operation_id)
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_traces trace WHERE trace.operation_id=c.operation_id)
AND (SELECT COUNT(*) FROM project_io_catalogue_index_steps k WHERE k.operation_id=c.operation_id)=2
AND typeof(pub.body_hash)='text' AND length(pub.body_hash)=64 AND length(CAST(pub.body_hash AS BLOB))=64 AND pub.body_hash NOT GLOB '*[^0-9a-f]*'
AND typeof(priv.body_hash)='text' AND length(priv.body_hash)=64 AND length(CAST(priv.body_hash AS BLOB))=64 AND priv.body_hash NOT GLOB '*[^0-9a-f]*'
AND NOT EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=c.operation_id
 AND (s.state IS NOT 'confirmed' OR typeof(s.result_status)<>'integer' OR s.result_status NOT BETWEEN 200 AND 299))
AND EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN projects p ON p.id=a.project_id
 WHERE a.operation_id=c.operation_id AND a.project_id=o.project_id AND a.source_key=o.source_key
 AND a.previous_generation=o.source_generation AND p.ready=1)
${AFFECTED_PROJECTS_CURRENT}
${SOURCE_PIN_CURRENT}`;

/** Repeated observation grants no new I/O. The operator path verifies the configured stores before settlement. */
export class SqlCatalogueRecovery {
  constructor(private readonly db: ISqlDatabase) {}

  read(id: string): Promise<IRecoverableCatalogue | null> {
    return this.db.prepare(`SELECT o.project_id,o.target_name,o.source_key,o.source_generation,o.provider_generation,
 c.state,o.state AS operation_state,p.digest,p.public_hash,p.private_hash
 FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
 LEFT JOIN project_io_catalogue_plans p USING(operation_id) WHERE c.operation_id=?`).bind(id).first<IRecoverableCatalogue>();
  }

  /** Reads a non-service operation that never entered `project_io_catalogues`. */
  readPreCatalogueOperation(id: string): Promise<IPreCatalogueOperation | null> {
    return this.db.prepare(`SELECT o.operation_id,o.project_id,o.target_name,o.state,o.credential_end_ms
 FROM project_io_operations o WHERE o.operation_id=? AND o.target_name<>'services'
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues c WHERE c.operation_id=o.operation_id)`)
      .bind(id).first<IPreCatalogueOperation>();
  }

  /** Settles one expired or stale-uncertain pre-catalogue operation safely. */
  async settleExpiredPreCatalogueOperation(id: string): Promise<'completed' | 'active' | 'missing'> {
    const predicateO = preCatalogueSettlePredicate('o', RESOURCE_SQL_NOW);
    const predicateDirect = preCatalogueSettlePredicate('project_io_operations', RESOURCE_SQL_NOW);
    const updated = await this.db.batch([
      this.db.prepare(`UPDATE project_io_steps SET state='confirmed' WHERE operation_id=? AND state IN ('claimed','uncertain')
 AND EXISTS(SELECT 1 FROM project_io_operations o WHERE o.operation_id=project_io_steps.operation_id
   AND o.target_name<>'services' AND ${predicateO}
   AND NOT EXISTS(SELECT 1 FROM project_io_catalogues c WHERE c.operation_id=o.operation_id))`).bind(id),
      this.db.prepare(`UPDATE project_io_operations SET state='completed' WHERE operation_id=? AND target_name<>'services'
 AND ${predicateDirect}
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues c WHERE c.operation_id=project_io_operations.operation_id)`).bind(id),
    ]);
    if (updated[1].meta.changes === 1) return 'completed';
    const current = await this.readPreCatalogueOperation(id);
    if (!current) return 'missing';
    return current.state === 'completed' ? 'completed' : 'active';
  }

  async traces(id: string): Promise<{ trace_key: string; body_hash: string }[]> {
    const rows = await this.db.prepare(`SELECT t.trace_key,t.body_hash FROM project_io_catalogue_traces t
 JOIN project_io_steps s USING(operation_id,step_id) WHERE t.operation_id=? AND s.state<>'confirmed'`).bind(id).all<{ trace_key: string; body_hash: string }>();
    return rows.results;
  }

  async check(id: string, digest: string): Promise<void> {
    if (!await this.db.prepare('SELECT 1 ' + READY).bind(id, digest).first()) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  /** A finished catalogue already has a durable SQL proof for all writes. An empty old phase never dispatched one. */
  async finishWithoutWrites(id: string): Promise<boolean> {
    const updated = await this.db.batch([
      this.db.prepare(`UPDATE project_io_catalogues SET state='completed' WHERE operation_id=? AND state IN ('uncertain','pending')
 AND deadline_ms<=${RESOURCE_SQL_NOW} AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_plans WHERE operation_id=?)
 AND NOT EXISTS(SELECT 1 FROM project_io_steps WHERE operation_id=?)`).bind(id, id, id),
      this.db.prepare(`UPDATE project_io_operations SET state='completed' WHERE operation_id=? AND state IN ('active','uncertain')
 AND EXISTS(SELECT 1 FROM project_io_catalogues WHERE operation_id=? AND state='completed')
 AND NOT EXISTS(SELECT 1 FROM project_io_steps WHERE operation_id=? AND state<>'confirmed')`).bind(id, id, id),
    ]);
    return updated[1].meta.changes === 1;
  }

  confirmedLegacyIndexes(id: string): Promise<TIndexHashes | null> {
    return this.db.prepare('SELECT pub.body_hash AS public, priv.body_hash AS private ' + CONFIRMED_LEGACY_INDEXES).bind(id).first<TIndexHashes>();
  }

  /** The caller has observed the exact hashes in both configured stores. Recheck the journal before closing it. */
  async settleConfirmedLegacyIndexes(id: string, hashes: TIndexHashes): Promise<boolean> {
    const updated = await this.db.batch([
      this.db.prepare(`UPDATE project_io_catalogues SET state='completed' WHERE operation_id=(SELECT c.operation_id ${CONFIRMED_LEGACY_INDEXES}
 AND pub.body_hash=? AND priv.body_hash=?)`).bind(id, hashes.public, hashes.private),
      this.db.prepare('UPDATE project_io_operations SET state=\'completed\' WHERE operation_id=? AND changes()=1').bind(id),
      this.db.prepare(`UPDATE project_resource_catalogues SET operations_hash=NULL,operations_json=NULL,checked_at_ms=NULL,expires_at_ms=NULL
 WHERE changes()=1 AND (project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)
 OR (EXISTS(SELECT 1 FROM project_io_catalogues WHERE operation_id=? AND brand IS NULL) AND project_id IN(SELECT id FROM projects WHERE status='active')))`).bind(id, id),
    ]);
    return updated[1].meta.changes === 1;
  }

  async settle(id: string, digest: string): Promise<void> {
    const state = await this.read(id);
    if (state?.state === 'completed' && state.operation_state === 'completed') return;
    try {
      await this.db.batch([
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 ' + READY + ')').bind(id, digest),
        this.db.prepare('UPDATE project_io_steps SET state=\'confirmed\',result_status=200 WHERE operation_id=? AND state<>\'confirmed\'').bind(id),
        this.db.prepare(`UPDATE project_resource_catalogues SET operations_hash=NULL,operations_json=NULL,checked_at_ms=NULL,expires_at_ms=NULL
 WHERE project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)
 OR (EXISTS(SELECT 1 FROM project_io_catalogues WHERE operation_id=? AND brand IS NULL) AND project_id IN(SELECT id FROM projects WHERE status='active'))`).bind(id, id),
        this.db.prepare('UPDATE project_io_catalogues SET state=\'completed\' WHERE operation_id=?').bind(id),
        this.db.prepare('UPDATE project_io_operations SET state=\'completed\' WHERE operation_id=?').bind(id),
      ]);
    } catch (error) {
      const current = await this.read(id);
      if (current?.state !== 'completed' || current.operation_state !== 'completed') throw error;
    }
  }
}
