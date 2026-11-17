import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS, SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like } from './sqlite';

function stepsOf(source: 'embedded' | 'files') {
  if (source === 'embedded') return REGISTRY_MIGRATIONS;
  const dir = process.env.MOSETTA_RETENTION_MIGRATIONS ?? path.resolve('packages/tenancy/migrations');
  return fs.readdirSync(dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort()
    .map((name) => ({ name: name.slice(0, -4), sql: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

function legacyDb(source: 'embedded' | 'files') {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const steps = stepsOf(source);
  for (const step of steps.filter((one) => one.name < '0014_people_by_id')) db.exec(step.sql);
  db.prepare('INSERT INTO users(via,login,project_limit,created_at)VALUES(?,?,?,?)').run('github', 'fixture-person', 3, '2026-11-16T00:00:00Z');
  db.prepare('INSERT INTO projects(id,subdomain,namespace,status,mode,storage_prefix,created_at)VALUES(?,?,?,?,?,?,?)')
    .run('retained-project', 'retained', 'retained', 'active', 'shared', 'projects/retained-project/', '2026-11-16T00:00:00Z');
  db.prepare('INSERT INTO members(project_id,via,login,role)VALUES(?,?,?,?)').run('retained-project', 'github', 'fixture-person', 'owner');
  db.prepare('INSERT INTO project_resources(project_id,id,kind,title,ref,added_via,added_login,added_at)VALUES(?,?,?,?,?,?,?,?)')
    .run('retained-project', 'resource-fixture', 'web', 'Fixture', '{}', 'github', 'fixture-person', '2026-11-16T00:00:00Z');
  db.prepare('INSERT INTO project_journal(project_id,at,by_via,by_login,source,action,summary)VALUES(?,?,?,?,?,?,?)')
    .run('retained-project', '2026-11-16T00:00:00Z', 'github', 'fixture-person', 'editor', 'fixture', 'Fixture');
  db.exec('CREATE TABLE assistant_usage(installation TEXT,login TEXT,day TEXT,turns INTEGER,cost REAL,prompt_tokens INTEGER,completion_tokens INTEGER,PRIMARY KEY(installation,login,day));'
    + 'CREATE TABLE assistant_onboarding(installation TEXT PRIMARY KEY,budget REAL,spent REAL,at TEXT);'
    + 'CREATE TABLE arbitrary_app_data(id TEXT PRIMARY KEY,value BLOB);');
  db.prepare('INSERT INTO assistant_usage VALUES(?,?,?,?,?,?,?)').run('installation-fixture', 'legacy-display', '2026-11-16', 7, 1.25, 100, 50);
  db.prepare('INSERT INTO assistant_onboarding VALUES(?,?,?,?)').run('installation-fixture', 10, 3.75, '2026-11-16T00:00:00Z');
  db.prepare('INSERT INTO arbitrary_app_data VALUES(?,?)').run('fixture', new Uint8Array([0, 1, 255]));
  const tables = ['project_resources', 'project_journal', 'assistant_usage', 'assistant_onboarding', 'arbitrary_app_data'];
  const before = tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all());
  db.exec('BEGIN');
  try {
    for (const step of steps.filter((one) => one.name >= '0014_people_by_id')) db.exec(step.sql);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK'); db.close(); throw error;
  }
  return { db, tables, before };
}

for (const source of ['embedded', 'files'] as const) describe(`nonempty legacy app retention through all ${source} migrations`, () => {
  it('preserves exact resource, journal, usage, budget and unknown app rows with valid integrity and foreign keys', () => {
    const { db, tables, before } = legacyDb(source);
    try {
      expect(tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all())).toEqual(before);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM grants').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM identity_bootstrap').get()).toEqual({ n: 0 });
      for (const name of ['project_resources', 'project_journal']) {
        const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${name})`).all();
        expect(foreignKeys).toEqual([expect.objectContaining({ table: 'projects', on_delete: 'NO ACTION' })]);
      }
    } finally {
      db.close();
    }
  });

  it('blocks project deletion without cascading or discarding its retained archive and rolls back registry changes', async () => {
    const { db, tables, before } = legacyDb(source);
    try {
      await expect(new SqlRegistry(d1Like(db)).remove('retained-project')).rejects.toThrow(/FOREIGN KEY/);
      expect(tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all())).toEqual(before);
      expect(db.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM grants').get()).toEqual({ n: 1 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      db.close();
    }
  });
});
