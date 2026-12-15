import type { ISqlDatabase, ISqlStatement } from './sql/database';

interface ISchemaObjectRow {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
}

interface ITableInfoRow {
  readonly name: string;
}

interface IExistsRow {
  readonly missing: number;
}

interface ISchemaSnapshot {
  readonly tables: Set<string>;
  readonly indexes: Set<string>;
  readonly triggers: Map<string, string | null>;
}

interface ICatchupPlan {
  readonly db: ISqlDatabase;
  readonly snapshot: ISchemaSnapshot;
  readonly statements: ISqlStatement[];
  readonly repaired: string[];
}

const SCHEMA_QUERY_SQL = `SELECT type, name, sql FROM sqlite_schema
WHERE (type = 'table' AND name IN ('projects', 'project_roles', 'tile_palettes', 'project_io_palette_ensures', 'identity_sessions', 'project_external_tile_hosts', 'project_domains'))
   OR (type = 'index' AND name IN ('tile_palettes_id', 'project_external_tile_hosts_by_project', 'project_domains_by_project'))
   OR (type = 'trigger' AND name IN ('project_io_palette_ensure', 'project_subdomain_immutable'))`;

const SUBDOMAIN_IMMUTABLE_TRIGGER_SQL = `CREATE TRIGGER project_subdomain_immutable BEFORE UPDATE OF subdomain ON projects
WHEN NEW.subdomain IS NOT OLD.subdomain
BEGIN SELECT RAISE(ABORT,'Project subdomain is immutable'); END`;

const PALETTE_ENSURE_TRIGGER_SQL = `CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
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
END`;

const CREATE_EXTERNAL_TILE_HOSTS_SQL = `CREATE TABLE IF NOT EXISTS project_external_tile_hosts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, url)
)`;

const CREATE_PROJECT_DOMAINS_SQL = `CREATE TABLE IF NOT EXISTS project_domains (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  verification_token TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL
)`;

async function readSchemaSnapshot(db: ISqlDatabase): Promise<ISchemaSnapshot> {
  const { results } = await db.prepare(SCHEMA_QUERY_SQL).all<ISchemaObjectRow>();
  const tables = new Set<string>();
  const indexes = new Set<string>();
  const triggers = new Map<string, string | null>();
  for (const row of results) {
    if (row.type === 'table') tables.add(row.name);
    else if (row.type === 'index') indexes.add(row.name);
    else if (row.type === 'trigger') triggers.set(row.name, row.sql ?? null);
  }
  return { tables, indexes, triggers };
}

async function readColumns(db: ISqlDatabase, tableName: string): Promise<Set<string>> {
  const { results } = await db.prepare(`PRAGMA table_info(${tableName})`).all<ITableInfoRow>();
  return new Set(results.map((row) => row.name));
}

async function collectPaletteTableCatchup(plan: ICatchupPlan): Promise<void> {
  const { db, snapshot, statements, repaired } = plan;
  if (!snapshot.tables.has('tile_palettes')) return;
  const cols = await readColumns(db, 'tile_palettes');
  if (!cols.has('id')) {
    statements.push(db.prepare('ALTER TABLE tile_palettes ADD COLUMN id TEXT'));
    statements.push(db.prepare('UPDATE tile_palettes SET id = \'pal_\' || lower(hex(randomblob(12))) WHERE id IS NULL'));
    repaired.push('0045_tile_palettes.id');
  } else {
    const missing = await db.prepare('SELECT 1 AS missing FROM tile_palettes WHERE id IS NULL LIMIT 1').first<IExistsRow>();
    if (missing) {
      statements.push(db.prepare('UPDATE tile_palettes SET id = \'pal_\' || lower(hex(randomblob(12))) WHERE id IS NULL'));
      repaired.push('0045_tile_palettes.backfill_id');
    }
  }
  if (!snapshot.indexes.has('tile_palettes_id')) {
    statements.push(db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS tile_palettes_id ON tile_palettes(id)'));
    repaired.push('0045_tile_palettes_id');
  }
}

async function collectPaletteEnsureCatchup(plan: ICatchupPlan): Promise<void> {
  const { db, snapshot, statements, repaired } = plan;
  if (!snapshot.tables.has('project_io_palette_ensures')) return;
  const cols = await readColumns(db, 'project_io_palette_ensures');
  if (!cols.has('palette_id')) {
    statements.push(db.prepare('ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT'));
    repaired.push('0045_project_io_palette_ensures.palette_id');
  }
  const triggerSql = snapshot.triggers.get('project_io_palette_ensure') ?? null;
  if (!snapshot.triggers.has('project_io_palette_ensure') || !triggerSql?.includes('NEW.palette_id')) {
    statements.push(db.prepare('DROP TRIGGER IF EXISTS project_io_palette_ensure'));
    statements.push(db.prepare(PALETTE_ENSURE_TRIGGER_SQL));
    repaired.push('0045_project_io_palette_ensure');
  }
}

async function collectSessionsCatchup(plan: ICatchupPlan): Promise<void> {
  const { db, snapshot, statements, repaired } = plan;
  if (!snapshot.tables.has('identity_sessions')) return;
  const cols = await readColumns(db, 'identity_sessions');
  if (!cols.has('dismissed_at')) {
    statements.push(db.prepare('ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER'));
    repaired.push('0046_identity_sessions.dismissed_at');
  }
}

function collectProjectTablesCatchup(plan: ICatchupPlan): void {
  const { db, snapshot, statements, repaired } = plan;
  if (!snapshot.tables.has('projects')) return;
  if (!snapshot.tables.has('project_external_tile_hosts')) {
    statements.push(db.prepare(CREATE_EXTERNAL_TILE_HOSTS_SQL));
    repaired.push('0047_project_external_tile_hosts');
  }
  if (!snapshot.indexes.has('project_external_tile_hosts_by_project')) {
    statements.push(db.prepare('CREATE INDEX IF NOT EXISTS project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id)'));
    repaired.push('0047_project_external_tile_hosts_by_project');
  }
  if (!snapshot.tables.has('project_domains')) {
    statements.push(db.prepare(CREATE_PROJECT_DOMAINS_SQL));
    repaired.push('0048_project_domains');
  }
  if (!snapshot.indexes.has('project_domains_by_project')) {
    statements.push(db.prepare('CREATE INDEX IF NOT EXISTS project_domains_by_project ON project_domains(project_id)'));
    repaired.push('0048_project_domains_by_project');
  }
  if (!snapshot.triggers.has('project_subdomain_immutable')) {
    statements.push(db.prepare(SUBDOMAIN_IMMUTABLE_TRIGGER_SQL));
    repaired.push('0049_project_subdomain_immutable');
  }
}

const LEGACY_ROLE_OPERATIONS: Readonly<Record<string, string>> = {
  'assistant.use': '@mosetta/assistant.use',
  'cabinet.operate': '@mosetta/platform.operate',
};

interface ILegacyRoleRow {
  readonly project_id: string;
  readonly id: string;
  readonly allowances: string;
}

function rewriteLegacyRoleAllowances(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    // safe: malformed JSON is left untouched rather than corrupting role rows
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let changed = false;
  const seen = new Set<string>();
  const next: unknown[] = [];
  for (const item of parsed) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as { permission?: unknown; scopeId?: unknown };
      const mapped = typeof rec.permission === 'string' ? LEGACY_ROLE_OPERATIONS[rec.permission] : undefined;
      const permission = mapped ?? rec.permission;
      if (mapped) changed = true;
      if (typeof permission === 'string' && typeof rec.scopeId === 'string') {
        const key = `${permission}\0${rec.scopeId}`;
        if (seen.has(key)) {
          changed = true;
          continue;
        }
        seen.add(key);
      }
      next.push(mapped ? { ...rec, permission } : item);
      continue;
    }
    next.push(item);
  }
  return changed ? JSON.stringify(next) : null;
}

async function collectLegacyRoleOperationsCatchup(plan: ICatchupPlan): Promise<void> {
  const { db, snapshot, statements, repaired } = plan;
  if (!snapshot.tables.has('project_roles')) return;
  const { results } = await db.prepare(
    'SELECT project_id, id, allowances FROM project_roles WHERE allowances LIKE \'%"assistant.use"%\' OR allowances LIKE \'%"cabinet.operate"%\'',
  ).all<ILegacyRoleRow>();
  let touched = false;
  for (const row of results) {
    const rewritten = rewriteLegacyRoleAllowances(row.allowances);
    if (!rewritten) continue;
    statements.push(db.prepare('UPDATE project_roles SET allowances = ? WHERE project_id = ? AND id = ?').bind(rewritten, row.project_id, row.id));
    touched = true;
  }
  if (touched) repaired.push('0050_project_roles_legacy_operations');
}

/**
 * Idempotently repairs pre-squash (`0001..0044`) registry databases that already record `0001_init`
 * in `_mosetta_migrations` by applying any missing `0045..0050` schema objects atomically.
 */
export async function reconcileRegistrySchema(db: ISqlDatabase): Promise<string[]> {
  const snapshot = await readSchemaSnapshot(db);
  if (snapshot.tables.size === 0) return [];
  const plan: ICatchupPlan = { db, snapshot, statements: [], repaired: [] };
  await collectPaletteTableCatchup(plan);
  await collectPaletteEnsureCatchup(plan);
  await collectSessionsCatchup(plan);
  collectProjectTablesCatchup(plan);
  await collectLegacyRoleOperationsCatchup(plan);
  if (plan.statements.length > 0) {
    await db.batch(plan.statements);
  }
  return plan.repaired;
}
