-- Root person-owned data. Project identifiers are context only, deliberately no project FK.
CREATE TABLE personal_memory_conversations (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  updated_at TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  PRIMARY KEY(project_id, person_id, conversation_id)
);
CREATE TABLE personal_memory_tasks (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  task_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  consumed_operation TEXT,
  PRIMARY KEY(project_id, person_id, task_id)
);
-- Approved offline imports preserve full originals, counters and provenance without runtime aliases.
CREATE TABLE personal_memory_imports (
  manifest_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  PRIMARY KEY(manifest_id, source_key)
);
CREATE TABLE personal_memory_operations (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  command TEXT NOT NULL CHECK(command IN ('keep', 'remove', 'take')),
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  at TEXT NOT NULL,
  response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json))
);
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
