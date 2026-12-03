import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW } from '../resources/reserveSql';

export interface IRecoverableCatalogue {
  project_id: string; target_name: string; source_key: string; source_generation: number; provider_generation: string;
  state: string; operation_state: string; digest: string | null; public_hash: string | null; private_hash: string | null;
}

// Old leases must have elapsed. Only unresolved root-index writes described by this exact plan can be settled.
const READY = `FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
JOIN project_io_catalogue_plans plan USING(operation_id)
WHERE c.operation_id=? AND plan.digest=? AND c.state IN ('uncertain','pending') AND o.state IN ('uncertain','active')
AND c.deadline_ms<=${RESOURCE_SQL_NOW} AND o.permission='code.release'
AND NOT EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=c.operation_id AND s.state<>'confirmed' AND NOT EXISTS(
 SELECT 1 FROM project_io_catalogue_index_steps k WHERE k.operation_id=s.operation_id AND k.step_id=s.step_id
 AND k.body_hash=CASE k.side WHEN 'public' THEN plan.public_hash ELSE plan.private_hash END)
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_traces audit WHERE audit.operation_id=s.operation_id AND audit.step_id=s.step_id))
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a LEFT JOIN project_resource_catalogues r USING(project_id)
 LEFT JOIN projects p ON p.id=a.project_id WHERE a.operation_id=c.operation_id AND
 (p.status IS NOT 'active' OR r.source_key IS NOT a.source_key OR r.source_generation IS NOT a.next_generation))
AND (o.source_policy IS NULL OR EXISTS(SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin USING(deployment_id)
 WHERE d.deployment_id=json_extract(o.source_policy,'$.deploymentId') AND d.revision=json_extract(o.source_policy,'$.revision') AND d.enabled=1
 AND pin.slot=json_extract(o.source_policy,'$.slot') AND pin.pin_id=json_extract(o.source_policy,'$.pinId') AND pin.enabled=1))`;

/** Repeated observation grants no new I/O. The operator path verifies the configured stores before settlement. */
export class SqlCatalogueRecovery {
  constructor(private readonly db: ISqlDatabase) {}

  read(id: string): Promise<IRecoverableCatalogue | null> {
    return this.db.prepare(`SELECT o.project_id,o.target_name,o.source_key,o.source_generation,o.provider_generation,
 c.state,o.state AS operation_state,p.digest,p.public_hash,p.private_hash
 FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
 LEFT JOIN project_io_catalogue_plans p USING(operation_id) WHERE c.operation_id=?`).bind(id).first<IRecoverableCatalogue>();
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
