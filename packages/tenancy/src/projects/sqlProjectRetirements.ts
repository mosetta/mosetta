import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IAccessProof } from '@mosetta/identity';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_CATALOGUE_TRANSITION_GUARD, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD } from '../resources/reserveSql';
import { PROJECT_IO_PENDING_GUARD } from '../projectIo/guardSql';
import { SERVICE_TECHNICAL_PENDING_GUARD } from '../projectIo/sqlServiceTechnical';
import type { IProjectRetirementIntent, IProjectRetirementRecord, TProjectRetirementResult } from './retirementModel';

export interface IProjectRetirementBusyReasons {
  readonly ownership: boolean;
  readonly mutations: boolean;
  readonly execution: boolean;
  readonly initializations: boolean;
  readonly creations: boolean;
  readonly projectIo: boolean;
  readonly catalogues: boolean;
  readonly serviceTechnical: boolean;
}

/** A status change also invalidates every project consuming this project's palette. */
const affected = '(SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)';
export const PROJECT_RETIREMENT_IDLE_GUARD = `
 AND NOT EXISTS(SELECT 1 FROM resource_ownership r WHERE r.project_id IN ${affected} AND r.active_operation_id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM resource_mutations m WHERE m.project_id IN ${affected} AND m.state IN ('reserved','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id WHERE m.project_id IN ${affected} AND e.state IN ('owned','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_initializations x WHERE x.project_id IN ${affected} AND x.state='pending')
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN ${affected} OR creation.template_project_id IN ${affected}))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN ${affected} AND NOT(1=1 ${PROJECT_IO_PENDING_GUARD.replaceAll('p.id', 'candidate.id')} ${SERVICE_TECHNICAL_PENDING_GUARD.replaceAll('p.id', 'candidate.id')}))`;

interface IRow { retirement_id: string; project_id: string; subdomain: string; person_id: string; credential_key: string; original_proof: string; request_digest: string; retired_at_ms: number }
/** Only a fixed Root verifier/authority constructs intents. No physical cleanup API exists here. */
export class SqlProjectRetirements {
  constructor(private readonly database: ISqlDatabase) {}

  async read(projectId: string): Promise<IProjectRetirementRecord | null> {
    const row = await this.database.prepare('SELECT * FROM project_retirements WHERE project_id=?').bind(projectId).first<IRow>();
    return row ? { id: row.retirement_id, projectId: row.project_id, subdomain: row.subdomain, personId: row.person_id, credentialKey: row.credential_key,
      originalProof: JSON.parse(row.original_proof) as IAccessProof, digest: row.request_digest, retiredAtMs: row.retired_at_ms, repeated: true } : null;
  }

  async busy(projectId: string): Promise<boolean> {
    const row = await this.database.prepare(`SELECT NOT(1=1 ${PROJECT_RETIREMENT_IDLE_GUARD}) AS busy FROM projects p WHERE p.id=?`).bind(projectId).first<{ busy: number }>();
    if (!row) throw new IdentityError('FORBIDDEN'); return row.busy === 1;
  }

  /** Diagnostic breakdown of which idle-guard clauses currently block retirement (booleans only). */
  async busyReasons(projectId: string): Promise<IProjectRetirementBusyReasons | null> {
    const row = await this.database.prepare(`SELECT
 EXISTS(SELECT 1 FROM resource_ownership r WHERE r.project_id IN ${affected} AND r.active_operation_id IS NOT NULL) AS ownership,
 EXISTS(SELECT 1 FROM resource_mutations m WHERE m.project_id IN ${affected} AND m.state IN ('reserved','uncertain')) AS mutations,
 EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id WHERE m.project_id IN ${affected} AND e.state IN ('owned','uncertain')) AS execution,
 EXISTS(SELECT 1 FROM resource_initializations x WHERE x.project_id IN ${affected} AND x.state='pending') AS initializations,
 EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN ${affected} OR creation.template_project_id IN ${affected})) AS creations,
 EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id IN ${affected} AND io.state<>'completed') AS projectIo,
 EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN ${affected} AND NOT(1=1 ${RESOURCE_CATALOGUE_TRANSITION_GUARD.replaceAll('p.id', 'candidate.id')})) AS catalogues,
 EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN ${affected} AND NOT(1=1 ${SERVICE_TECHNICAL_PENDING_GUARD.replaceAll('p.id', 'candidate.id')})) AS serviceTechnical
FROM projects p WHERE p.id=?`).bind(projectId).first<Record<keyof IProjectRetirementBusyReasons, number>>();
    if (!row) return null;
    return {
      ownership: row.ownership === 1,
      mutations: row.mutations === 1,
      execution: row.execution === 1,
      initializations: row.initializations === 1,
      creations: row.creations === 1,
      projectIo: row.projectIo === 1,
      catalogues: row.catalogues === 1,
      serviceTechnical: row.serviceTechnical === 1,
    };
  }

  async retire(intent: IProjectRetirementIntent): Promise<TProjectRetirementResult> {
    const p = intent.project; const check = intent.check;
    if (check.sourcePolicy?.slot !== 'platform' || !['active'].includes(p.status) || p.ready !== true || p.mode !== 'shared') throw new IdentityError('FORBIDDEN');
    try {
      const row = await this.database.prepare(`${RESOURCE_AUTHORITY_CTE}INSERT INTO project_retirements
(project_id,retirement_id,nonce,person_id,credential_key,original_proof,authority_json,request_digest,descriptor_json,subdomain,namespace,retired_at_ms)
SELECT p.id,?,i.nonce,json_extract(i.authority,'$.proof.personId'),i.credential_key,?,i.authority,?,?,p.subdomain,COALESCE(p.namespace,p.subdomain),t.now_ms
FROM input i,clock t JOIN projects p ON p.id=json_extract(i.intent,'$.projectId')
JOIN project_resource_catalogues c ON c.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
WHERE p.ready=1 AND p.mode='shared' AND p.id NOT IN (?,?)
 AND p.subdomain=? AND COALESCE(p.namespace,p.subdomain)=? AND p.storage_bucket IS ? AND p.storage_prefix=?
 AND json_extract(i.authority,'$.sourcePolicy.slot')='platform'
 AND (1=1 ${RESOURCE_CURRENT_GUARD}) AND (1=1 ${RESOURCE_FAMILY_GUARD}) AND (1=1 ${PROJECT_RETIREMENT_IDLE_GUARD})
 AND NOT EXISTS(SELECT 1 FROM project_retirements WHERE project_id=p.id)
RETURNING retirement_id,project_id,subdomain,retired_at_ms`)
        .bind(JSON.stringify(check), JSON.stringify({ projectId: p.id }), intent.nonce, intent.credentialKey, intent.id, JSON.stringify(check.proof), intent.digest, JSON.stringify(p),
          intent.cabinetProjectId, intent.templateProjectId, p.subdomain, p.namespace, p.storage.bucket, p.storage.prefix)
        .first<Pick<IRow, 'retirement_id' | 'project_id' | 'subdomain' | 'retired_at_ms'>>();
      if (!row) return { ok: false, code: await this.busy(p.id) ? 'BUSY' : 'CONFLICT' };
      return { ok: true, receipt: { id: row.retirement_id, projectId: row.project_id, subdomain: row.subdomain, retiredAtMs: row.retired_at_ms, repeated: false } };
    } catch (error) {
      // A possibly committed single-statement transaction is inspected only by a later explicit call.
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
