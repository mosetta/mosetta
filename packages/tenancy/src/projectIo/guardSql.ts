import { RESOURCE_AUTHORITY_CTE, RESOURCE_CATALOGUE_TRANSITION_GUARD, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD } from '../resources/reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from '../identity/sqlSourcePolicies';
import type { IProjectIoCheck } from './model';

export const PROJECT_IO_FROM = `FROM input i, clock t
JOIN projects p ON p.id = json_extract(i.intent, '$.projectId')
JOIN project_access_versions v ON v.project_id = p.id
JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')`;

/** Server-only check already verified against the fixed actual credential and current floor. */
export function projectIoGuard(check: IProjectIoCheck, projectId: string, ownedTransition?: string): { readonly cte: string; readonly select: string; readonly values: readonly unknown[] } {
  const source = check.sourcePolicy;
  return {
    cte: RESOURCE_AUTHORITY_CTE,
    select: `SELECT p.id ${PROJECT_IO_FROM} WHERE p.ready = 1
AND (${RESOURCE_CURRENT_GUARD.replace(RESOURCE_CATALOGUE_TRANSITION_GUARD, '').replace(/^ AND /, '')})
AND (${RESOURCE_FAMILY_GUARD.replace(/^ AND /, '')})${source ? '\nAND ' + ROOT_SOURCE_POLICY_GUARD : ''}\nAND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND ((transition.brand IS NULL AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_independent plan JOIN project_resource_catalogues witness ON witness.project_id=plan.project_id WHERE plan.project_id=p.id AND plan.operation_id=transition.operation_id AND witness.checked_at_ms>=plan.prepared_at_ms)) OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand))${ownedTransition ? ' AND transition.operation_id<>?' : ''})`,
    values: [JSON.stringify(check), JSON.stringify({ projectId }), '', JSON.stringify(check.proof),
      ...(source ? rootSourceGuardValues(source.slot, source) : []), ...(ownedTransition ? [ownedTransition] : [])],
  };
}

/** Root logical retirement uses the same active/uncertain operation and catalogue-phase block. */
export const PROJECT_IO_PENDING_GUARD = ` AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=p.id AND io.state<>'completed')${RESOURCE_CATALOGUE_TRANSITION_GUARD}`;
