/** SQLite's own clock is evaluated inside the guarded statement, after any RPC/queue delay. */
export const RESOURCE_SQL_NOW = '(CAST(strftime(\'%s\', \'now\') AS INTEGER) * 1000 + CAST(substr(strftime(\'%f\', \'now\'), 4, 3) AS INTEGER))';
/** Bounded cross-isolate clock skew tolerance for checkedAtMs (matches SqlProjectResourceCatalogues and MAX_CLOCK_SKEW_MS). */
export const RESOURCE_CLOCK_SKEW_MS = 5_000;

/** Shared primary snapshot and guards for reservation and every new external I/O step. */
export const RESOURCE_AUTHORITY_CTE = `WITH RECURSIVE
input(authority, intent, nonce, credential_key) AS (VALUES (?, ?, ?, ?)),
clock(now_ms) AS (SELECT ${RESOURCE_SQL_NOW}),
chain AS (
  SELECT g.*, 0 AS depth, json_array(g.id) AS visited FROM identity_grants g, input i
    WHERE g.id = json_extract(i.authority, '$.proof.grantId')
  UNION ALL
  SELECT p.*, c.depth + 1, json_insert(c.visited, '$[#]', p.id) FROM identity_grants p JOIN chain c ON p.id = c.parent_id
    WHERE c.depth < 8 AND NOT EXISTS (SELECT 1 FROM json_each(c.visited) WHERE value = p.id)
)
`;
/** Shared primary fences for resource and project lifecycle commands. */
export const RESOURCE_SOURCE_POLICY_GUARD = ` AND (json_type(i.authority, '$.sourcePolicy') IS NULL OR EXISTS (
 SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin ON pin.deployment_id = d.deployment_id
 WHERE d.deployment_id = json_extract(i.authority, '$.sourcePolicy.deploymentId')
 AND d.revision = json_extract(i.authority, '$.sourcePolicy.revision') AND d.enabled = 1
 AND pin.slot = json_extract(i.authority, '$.sourcePolicy.slot')
 AND pin.pin_id = json_extract(i.authority, '$.sourcePolicy.pinId') AND pin.enabled = 1))
`;
export const RESOURCE_CATALOGUE_TRANSITION_GUARD = ' AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>\'completed\' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand)))';
export const RESOURCE_CURRENT_GUARD = `${RESOURCE_SOURCE_POLICY_GUARD}${RESOURCE_CATALOGUE_TRANSITION_GUARD} AND p.status = 'active'
 AND c.source_key = json_extract(i.authority, '$.catalogue.sourceKey')
 AND c.source_generation = json_extract(i.authority, '$.catalogue.sourceGeneration')
 AND c.revision = json_extract(i.authority, '$.catalogue.revision')
 AND c.operations_hash = json_extract(i.authority, '$.catalogue.hash')
 AND c.expires_at_ms > t.now_ms
 AND v.revision = json_extract(i.authority, '$.accessRevision')
 AND json_extract(i.authority, '$.checkedAtMs') <= t.now_ms + ${RESOURCE_CLOCK_SKEW_MS}
 AND json_extract(i.authority, '$.sourceDeadlineMs') > t.now_ms
 AND (json_extract(i.authority, '$.cacheable') = 0 OR json_extract(i.authority, '$.decisionDeadlineMs') > t.now_ms)
 AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
 AND s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
 AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt') AND s.expires_at * 1000 > t.now_ms
 AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt')`;
export const RESOURCE_FAMILY_GUARD = ` AND ((json_extract(i.authority, '$.proof.kind') = 'session' AND s.kind = 'session' AND s.grant_id IS NULL)
   OR (json_extract(i.authority, '$.proof.kind') IN ('program', 'delegated')
     AND (json_extract(i.authority, '$.proof.kind') <> 'program' OR (s.kind = 'program' AND s.grant_id = json_extract(i.authority, '$.proof.grantId')))
     AND EXISTS (SELECT 1 FROM chain g WHERE g.depth = 0 AND g.kind = json_extract(i.authority, '$.proof.kind')
       AND g.audience = json_extract(i.authority, '$.proof.audience') AND g.parent_token_id IS json_extract(i.authority, '$.proof.parentTokenId'))
     AND NOT EXISTS (SELECT 1 FROM chain g WHERE g.person_id <> s.person_id OR g.session_id <> s.id OR g.revoked_at IS NOT NULL
       OR g.expires_at * 1000 <= t.now_ms OR g.expires_at < json_extract(i.authority, '$.proof.expiresAt')
       OR g.issued_at > json_extract(i.authority, '$.proof.issuedAt') OR g.expires_at > s.expires_at)
     AND EXISTS (SELECT 1 FROM chain root WHERE root.parent_id IS NULL
       AND ((s.kind = 'program' AND root.kind = 'program' AND root.id = s.grant_id) OR (s.kind = 'session' AND root.kind = 'delegated')))))`;

export const RESOURCE_AUTHORITY_JOINS = `JOIN project_access_versions v ON v.project_id = r.project_id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
JOIN projects p ON p.id = r.project_id
JOIN project_resource_catalogues c ON c.project_id = r.project_id
`;
export const RESOURCE_AUTHORITY_FROM = `FROM input i, clock t, resource_ownership r
${RESOURCE_AUTHORITY_JOINS}`;
/** Operations that mutate project-wide projections (published routes, roots, generation, site icon). */
const RESOURCE_PROJECTION_OP = '(json_extract(i.intent, \'$.operation\') IN (\'publish\', \'delete\', \'move\')'
  + ' OR (json_extract(i.intent, \'$.operation\') = \'metadata\' AND json_extract(i.intent, \'$.recovery.stagingRef\') IS NOT NULL))';

export const RESOURCE_AUTHORITY_GUARD = `WHERE r.project_id = json_extract(i.intent, '$.projectId') AND r.resource_id = json_extract(i.intent, '$.resourceId')
 AND r.incarnation = json_extract(i.intent, '$.incarnation') AND r.access_version = json_extract(i.intent, '$.accessVersion')
 AND (json_extract(i.intent, '$.operation') NOT IN ('move', 'delete') OR r.access_version < 9007199254740991)
 AND r.state = 'live' AND (r.active_operation_id IS NULL OR r.active_operation_id = json_extract(i.intent, '$.operationId'))
${RESOURCE_CURRENT_GUARD}
 AND (NOT ${RESOURCE_PROJECTION_OP} OR NOT EXISTS (SELECT 1 FROM resource_projection_locks WHERE project_id = r.project_id AND operation_id <> json_extract(i.intent, '$.operationId')))
 AND (json_extract(i.intent, '$.operation') <> 'move' OR EXISTS (SELECT 1 FROM project_scopes
   WHERE project_id = r.project_id AND id = json_extract(i.intent, '$.move.scopeId')))
 AND (json_extract(i.intent, '$.operation') <> 'move' OR (NOT EXISTS (SELECT 1 FROM resource_ownership target
   WHERE target.project_id = r.project_id AND target.kind = r.kind AND target.lookup_key = json_extract(i.intent, '$.move.lookupKey')
     AND target.resource_id <> r.resource_id AND target.state = 'live')
   AND NOT EXISTS (SELECT 1 FROM resource_lookup_locks l WHERE l.project_id = r.project_id AND l.kind = r.kind
     AND l.lookup_key = json_extract(i.intent, '$.move.lookupKey') AND l.operation_id <> json_extract(i.intent, '$.operationId'))))
${RESOURCE_FAMILY_GUARD}
`;

export const RESOURCE_RESERVATION_INSERT = `INSERT INTO resource_mutations
(operation_id, nonce, project_id, resource_id, incarnation, access_version, operation, intent_json, authority_json,
 credential_key, payload_digest, recovery_payload, staging_ref, projection, state, created_at_ms)
SELECT json_extract(i.intent, '$.operationId'), i.nonce, r.project_id, r.resource_id, r.incarnation, r.access_version,
 json_extract(i.intent, '$.operation'), i.intent, i.authority, i.credential_key, json_extract(i.intent, '$.payloadDigest'),
 json_extract(i.intent, '$.recovery.payload'), json_extract(i.intent, '$.recovery.stagingRef'),
 CASE WHEN ${RESOURCE_PROJECTION_OP} THEN 1 ELSE 0 END, 'reserved', t.now_ms
`;
export const RESOURCE_RESERVATION_CONFLICT = `ON CONFLICT (operation_id) DO UPDATE SET state = resource_mutations.state
WHERE resource_mutations.intent_json = excluded.intent_json AND resource_mutations.credential_key = excluded.credential_key`;
export const RESOURCE_RESERVE_SQL = `${RESOURCE_AUTHORITY_CTE}${RESOURCE_RESERVATION_INSERT}${RESOURCE_AUTHORITY_FROM}${RESOURCE_AUTHORITY_GUARD}${RESOURCE_RESERVATION_CONFLICT}`;
export const RESOURCE_NEW_RESERVE_SQL = `${RESOURCE_AUTHORITY_CTE}${RESOURCE_RESERVATION_INSERT}${RESOURCE_AUTHORITY_FROM}${RESOURCE_AUTHORITY_GUARD} AND changes() = 1
${RESOURCE_RESERVATION_CONFLICT}`;
