export const SCHEMA_TRIGGERS_PART_1 = `-- Triggers.

CREATE TRIGGER media_preview_lease_immutable BEFORE UPDATE ON media_preview_leases BEGIN
  SELECT RAISE(ABORT, 'media preview lease is immutable');
END;

CREATE TRIGGER media_resource_publication_immutable BEFORE UPDATE OF project_id, resource_id, incarnation, operation_id, copy_digest, public_url ON media_resource_publications BEGIN
  SELECT RAISE(ABORT, 'media publication plan is immutable');
END;

CREATE TRIGGER media_resource_publication_result_once BEFORE UPDATE OF public_version, request_digest ON media_resource_publications
WHEN OLD.public_version IS NOT NULL OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication result is immutable');
END;

CREATE TRIGGER media_resource_publication_state_once BEFORE UPDATE OF state ON media_resource_publications
WHEN OLD.state <> 'sealed' OR NEW.state <> 'published' OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication transition is immutable');
END;

CREATE TRIGGER media_saved_immutable BEFORE UPDATE ON media_saved_resources BEGIN
  SELECT RAISE(ABORT, 'saved media is immutable');
END;

CREATE TRIGGER media_storage_binding_immutable BEFORE UPDATE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding cannot change');
END;

CREATE TRIGGER media_storage_binding_retained BEFORE DELETE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding is retained');
END;

CREATE TRIGGER media_ticket_immutable BEFORE UPDATE ON media_upload_tickets BEGIN
  SELECT RAISE(ABORT, 'media ticket is immutable');
END;

CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
WHEN NOT EXISTS (SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'Media requires a known physical binding');
END;

CREATE TRIGGER personal_memory_command AFTER INSERT ON personal_memory_operations BEGIN
  INSERT INTO personal_memory_conversations(project_id,person_id,conversation_id,title,state_json,updated_at,operation_id)
    SELECT NEW.project_id,NEW.person_id,json_extract(NEW.request_json,'$.id'),json_extract(NEW.request_json,'$.title'),
      json_extract(NEW.request_json,'$.state'),NEW.at,NEW.operation_id WHERE NEW.command='keep'
    ON CONFLICT(project_id,person_id,conversation_id) DO UPDATE SET title=excluded.title,state_json=excluded.state_json,
      updated_at=excluded.updated_at,operation_id=excluded.operation_id;
  DELETE FROM personal_memory_conversations WHERE NEW.command='remove' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id=json_extract(NEW.request_json,'$.id');
  DELETE FROM personal_memory_conversations WHERE NEW.command='keep' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id IN (SELECT conversation_id FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id LIMIT -1 OFFSET 50);
  UPDATE personal_memory_operations SET response_json=(SELECT json_object('task',json_extract(payload_json,'$.task'),
      'from',json_extract(payload_json,'$.from')) FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1) WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_tasks SET consumed_operation=NEW.operation_id WHERE NEW.command='take' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND task_id=(SELECT task_id FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1);
  UPDATE personal_memory_operations SET response_json=COALESCE(response_json,'null') WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_operations SET response_json=(SELECT json_group_array(json_object('id',conversation_id,'title',title,'updatedAt',updated_at))
    FROM (SELECT conversation_id,title,updated_at FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id)) WHERE operation_id=NEW.operation_id AND NEW.command IN ('keep','remove');
END;

CREATE TRIGGER personal_memory_operation_immutable BEFORE UPDATE OF operation_id,project_id,person_id,command,request_digest,request_json,at
  ON personal_memory_operations BEGIN SELECT RAISE(ABORT,'personal operation is immutable'); END;

CREATE TRIGGER project_creation_immutable BEFORE UPDATE OF id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,created_at_ms ON project_creations BEGIN
 SELECT RAISE(ABORT,'Project creation intent is immutable');
END;

CREATE TRIGGER project_creation_manifest_immutable BEFORE UPDATE OF template_manifest_json,template_digest ON project_creations
WHEN OLD.template_digest IS NOT NULL BEGIN SELECT RAISE(ABORT,'Template manifest is immutable'); END;

CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;

CREATE TRIGGER project_creation_step_immutable BEFORE UPDATE OF creation_id,step_id,nonce,request_digest ON project_creation_steps BEGIN
 SELECT RAISE(ABORT,'Project creation step is immutable');
END;

CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;

CREATE TRIGGER project_creation_step_transition BEFORE UPDATE OF state ON project_creation_steps
WHEN OLD.state = 'completed' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation step cannot be replayed'); END;

CREATE TRIGGER project_creation_transition BEFORE UPDATE OF state ON project_creations
WHEN OLD.state <> 'running' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation cannot be restarted'); END;

CREATE TRIGGER project_invitation_history BEFORE DELETE ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation history is retained');
END;

CREATE TRIGGER project_invitation_immutable BEFORE UPDATE OF id, project_id, secret_hash, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, ceiling, origin_json, created_at_ms, expires_at_ms ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation intent is immutable');
END;

CREATE TRIGGER project_invitation_terminal BEFORE UPDATE OF state, accepted_by, changed_by, changed_at_ms ON project_invitations
WHEN OLD.state <> 'pending' BEGIN
  SELECT RAISE(ABORT, 'invitation is terminal');
END;

CREATE TRIGGER project_io_attachment_delete BEFORE DELETE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=OLD.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_attachment_insert BEFORE INSERT ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=NEW.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_attachment_update BEFORE UPDATE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand IN(OLD.brand,NEW.brand) AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_catalogue_projects_retained BEFORE DELETE ON project_io_catalogue_projects BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_catalogues_retained BEFORE DELETE ON project_io_catalogues BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_configuration_steps_retained BEFORE DELETE ON project_io_configuration_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_operation_identity BEFORE UPDATE OF
  nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,
  payload_digest,credential_key,original_proof,source_policy,credential_end_ms,created_at_ms
ON project_io_operations BEGIN SELECT RAISE(ABORT,'project I/O identity is immutable'); END;

CREATE TRIGGER project_io_operations_retained BEFORE DELETE ON project_io_operations BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END;

CREATE TRIGGER project_io_palette_ensures_retained BEFORE DELETE ON project_io_palette_ensures BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_step_identity BEFORE UPDATE OF nonce,request_digest,started_at_ms
ON project_io_steps BEGIN SELECT RAISE(ABORT,'project I/O step is immutable'); END;

CREATE TRIGGER project_io_steps_retained BEFORE DELETE ON project_io_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_ready_monotone BEFORE UPDATE OF ready ON projects
WHEN OLD.ready=1 AND NEW.ready<>1 BEGIN SELECT RAISE(ABORT,'Project readiness cannot be reset'); END;

CREATE TRIGGER project_retired_no_delete BEFORE DELETE ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Retired project is retained'); END;

CREATE TRIGGER project_retired_no_rebind BEFORE UPDATE OF id,subdomain,namespace,storage_bucket,storage_prefix,mode,public_origin ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND (NEW.id IS NOT OLD.id OR NEW.subdomain IS NOT OLD.subdomain OR NEW.namespace IS NOT OLD.namespace
 OR NEW.storage_bucket IS NOT OLD.storage_bucket OR NEW.storage_prefix IS NOT OLD.storage_prefix
 OR NEW.mode IS NOT OLD.mode OR NEW.public_origin IS NOT OLD.public_origin)
BEGIN SELECT RAISE(ABORT,'Retired project address and storage are retained'); END;

CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id) AND NEW.status<>'deleting'
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;

CREATE TRIGGER project_subdomain_immutable BEFORE UPDATE OF subdomain ON projects
WHEN NEW.subdomain IS NOT OLD.subdomain
BEGIN SELECT RAISE(ABORT,'Project subdomain is immutable'); END;
`;
