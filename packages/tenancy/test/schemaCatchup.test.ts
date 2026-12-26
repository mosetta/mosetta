import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PALETTE_ID_RE,
  REGISTRY_MIGRATIONS,
  SqlRegistry,
  reconcileRegistrySchema,
} from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const PRE_0045_TRIGGER = `CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO tile_palettes(brand,project_id,created_at) VALUES(NEW.brand,NEW.project_id,NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM tile_palettes WHERE brand=NEW.brand AND project_id=NEW.project_id);
  INSERT INTO palette_attachments(project_id,brand,attached_at) VALUES(NEW.project_id,NEW.brand,NEW.created_at_ms)
    ON CONFLICT(project_id,brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation=(SELECT source_generation FROM project_resource_catalogues WHERE project_id=NEW.project_id)
    WHERE operation_id=NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM project_io_palette_ensures WHERE operation_id=NEW.operation_id
    AND next_generation IN(previous_generation,previous_generation+1));
END;`;

function createPre0045Database(): DatabaseSync {
  const baseline = REGISTRY_MIGRATIONS[0].sql;
  const pre0045Sql = baseline
    .replace(', dismissed_at INTEGER', '')
    .replace('\n, id TEXT);', ');')
    .replace('\n, palette_id TEXT);', ');')
    .replace(/CREATE TABLE project_domains \([\s\S]*?\);\n\n/, '')
    .replace(/CREATE TABLE project_external_tile_hosts \([\s\S]*?\);\n\n/, '')
    .replace('CREATE INDEX project_domains_by_project ON project_domains(project_id);\n\n', '')
    .replace('CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);\n\n', '')
    .replace('CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);\n', '')
    .replace(/CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN[\s\S]*?END;/, PRE_0045_TRIGGER);

  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec(pre0045Sql);
  db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)')
    .run('0001_init', '2026-11-23T00:00:00Z');
  return db;
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
}

describe('reconcileRegistrySchema (0045..0048 pre-squash catchup)', () => {
  it('repairs all 0045..0048 objects on a pre-0045 database, backfills tile_palettes.id, and is idempotent', async () => {
    const db = createPre0045Database();

    // Confirm pre-0045 baseline is actually missing 0045..0048 objects.
    expect(columnsOf(db, 'tile_palettes')).not.toContain('id');
    expect(columnsOf(db, 'project_io_palette_ensures')).not.toContain('palette_id');
    expect(columnsOf(db, 'identity_sessions')).not.toContain('dismissed_at');
    expect(db.prepare('SELECT name FROM sqlite_schema WHERE name IN (\'project_external_tile_hosts\', \'project_domains\', \'tile_palettes_id\')').all()).toEqual([]);

    // Seed pre-0045 rows (user, identity_session, project, and tile_palette without id).
    db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (\'u_1\', \'github\', \'alice\', 5, \'2026-11-23T00:00:00Z\')').run();
    db.prepare('INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at) VALUES (\'sess_1\', \'u_1\', \'session\', NULL, \'Browser\', 1000, 2000)').run();
    db.prepare('INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, namespace) VALUES (\'proj_1\', \'acme\', \'active\', \'shared\', NULL, \'projects/proj_1/\', \'2026-11-23T00:00:00Z\', \'acme\')').run();
    db.prepare('INSERT INTO tile_palettes (brand, project_id, created_at) VALUES (\'acme\', \'proj_1\', \'2026-11-23T00:00:00Z\')').run();

    const repaired = await reconcileRegistrySchema(d1Like(db));
    expect(repaired).toEqual([
      '0045_tile_palettes.id',
      '0045_tile_palettes_id',
      '0045_project_io_palette_ensures.palette_id',
      '0045_project_io_palette_ensure',
      '0046_identity_sessions.dismissed_at',
      '0047_project_external_tile_hosts',
      '0047_project_external_tile_hosts_by_project',
      '0048_project_domains',
      '0048_project_domains_by_project',
    ]);

    expect(columnsOf(db, 'tile_palettes')).toContain('id');
    expect(columnsOf(db, 'project_io_palette_ensures')).toContain('palette_id');
    expect(columnsOf(db, 'identity_sessions')).toContain('dismissed_at');

    const paletteRow = db.prepare('SELECT id, brand, project_id FROM tile_palettes WHERE brand = \'acme\'').get() as {
      id: string | null;
      brand: string;
      project_id: string;
    };
    expect(paletteRow.id).toMatch(PALETTE_ID_RE);

    const sessionRow = db.prepare('SELECT id, dismissed_at FROM identity_sessions WHERE id = \'sess_1\'').get() as {
      id: string;
      dismissed_at: number | null;
    };
    expect(sessionRow).toEqual({ id: 'sess_1', dismissed_at: null });

    const objects = db.prepare(
      'SELECT type, name, sql FROM sqlite_schema WHERE name IN (\'tile_palettes_id\', \'project_io_palette_ensure\', \'project_external_tile_hosts\', \'project_external_tile_hosts_by_project\', \'project_domains\', \'project_domains_by_project\') ORDER BY name',
    ).all() as { type: string; name: string; sql: string }[];
    expect(objects.map((o) => o.name)).toEqual([
      'project_domains',
      'project_domains_by_project',
      'project_external_tile_hosts',
      'project_external_tile_hosts_by_project',
      'project_io_palette_ensure',
      'tile_palettes_id',
    ]);
    const trigger = objects.find((o) => o.name === 'project_io_palette_ensure');
    expect(trigger?.sql).toContain('NEW.palette_id');

    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');

    // Current registry queries require the numbered release migrations as well as schema repair.
    const palettePolicy = REGISTRY_MIGRATIONS.find(({ name }) => name === '0014_palette_capabilities')!;
    const paletteExtensions = REGISTRY_MIGRATIONS.find(({ name }) => name === '0016_palette_extensions')!;
    const retiredPaletteVersions = REGISTRY_MIGRATIONS.find(({ name }) => name === '0020_retired_palette_versions')!;
    const mcpOverrides = REGISTRY_MIGRATIONS.find(({ name }) => name === '0023_project_mcp_overrides')!;
    const allowedRedirectOrigins = REGISTRY_MIGRATIONS.find(({ name }) => name === '0024_allowed_redirect_origins')!;
    db.exec(palettePolicy.sql);
    db.exec(paletteExtensions.sql);
    db.exec(retiredPaletteVersions.sql);
    db.exec(mcpOverrides.sql);
    db.exec(allowedRedirectOrigins.sql);
    // Verify SqlRegistry queries touching 0045..0048 tables/columns work end-to-end.
    const registry = new SqlRegistry(d1Like(db));
    const project = await registry.byId('proj_1');
    expect(project?.subdomain).toBe('acme');
    expect((await registry.palette('acme'))?.id).toBe(paletteRow.id);
    const addedHost = await registry.externalTileHosts.add('proj_1', { url: 'https://tiles.acme.test/' });
    expect(addedHost.ok).toBe(true);
    const addedDomain = await registry.domains.add('proj_1', 'acme.example.com');
    expect(addedDomain.ok).toBe(true);

    // Second invocation is a strict no-op.
    expect(await reconcileRegistrySchema(d1Like(db))).toEqual([]);
  });

  it('applies the palette migration before repairing a pre-0047 registry', async () => {
    const db = createPre0045Database();
    const palettePolicy = REGISTRY_MIGRATIONS.find(({ name }) => name === '0014_palette_capabilities')!;
    db.exec(palettePolicy.sql);
    const repaired = await reconcileRegistrySchema(d1Like(db));
    expect(repaired).not.toContain('0047_project_external_tile_hosts');
    expect(columnsOf(db, 'project_external_tile_hosts')).toContain('pin_json');
    expect(columnsOf(db, 'project_palette_capabilities')).toContain('revision');
    expect(await reconcileRegistrySchema(d1Like(db))).toEqual([]);
  });

  it('backfills NULL tile_palettes.id rows when the column already exists', async () => {
    const db = migrated();
    databases.push(db);
    db.prepare('INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, namespace) VALUES (\'proj_cab\', \'platform\', \'active\', \'shared\', NULL, \'projects/proj_cab/\', \'2026-12-01T00:00:00Z\', \'platform\')').run();
    db.prepare('INSERT INTO tile_palettes (brand, project_id, created_at) VALUES (\'@mosetta/platform\', \'proj_cab\', \'2026-12-01T00:00:00Z\')').run();

    const repaired = await reconcileRegistrySchema(d1Like(db));
    expect(repaired).toEqual(['0045_tile_palettes.backfill_id']);
    const row = db.prepare('SELECT id FROM tile_palettes WHERE brand = \'@mosetta/platform\'').get() as { id: string };
    expect(row.id).toMatch(PALETTE_ID_RE);
    expect(await reconcileRegistrySchema(d1Like(db))).toEqual([]);
  });

  it('rewrites legacy assistant.use and cabinet.operate role allowances to scoped names idempotently', async () => {
    const db = migrated();
    databases.push(db);
    db.prepare('INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, namespace) VALUES (\'proj_docs\', \'docs\', \'active\', \'shared\', NULL, \'projects/proj_docs/\', \'2026-12-01T00:00:00Z\', \'@mosetta/docs\')').run();
    db.prepare('INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (?, ?, ?, ?, ?)')
      .run('proj_docs', 'editor', 'Editor', JSON.stringify([
        { permission: 'content.edit', scopeId: 'common' },
        { permission: 'assistant.use', scopeId: 'common' },
        { permission: '@mosetta/assistant.use', scopeId: 'common' },
        { permission: 'cabinet.operate', scopeId: '*' },
      ]), '[]');

    const repaired = await reconcileRegistrySchema(d1Like(db));
    expect(repaired).toEqual(['0050_project_roles_legacy_operations']);
    const row = db.prepare('SELECT allowances FROM project_roles WHERE project_id = \'proj_docs\' AND id = \'editor\'').get() as { allowances: string };
    expect(JSON.parse(row.allowances)).toEqual([
      { permission: 'content.edit', scopeId: 'common' },
      { permission: '@mosetta/assistant.use', scopeId: 'common' },
      { permission: '@mosetta/platform.operate', scopeId: '*' },
    ]);
    expect(await reconcileRegistrySchema(d1Like(db))).toEqual([]);
  });

  it('returns [] on a fresh 0001_init database and on an empty database', async () => {
    const freshDb = migrated();
    databases.push(freshDb);
    expect(await reconcileRegistrySchema(d1Like(freshDb))).toEqual([]);

    const emptyDb = new DatabaseSync(':memory:');
    databases.push(emptyDb);
    expect(await reconcileRegistrySchema(d1Like(emptyDb))).toEqual([]);
  });
});
