// The registry's schema twice: the plain SQL files wrangler applies to D1, and the module a host
// applies to a project's database. A new migration is a new file and a new entry — this
// keeps anybody from forgetting one of the two.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../src/tenancy';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

describe('the registry\'s migrations', () => {
  it('the module says exactly what the SQL files say, in their order', () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    expect(REGISTRY_MIGRATIONS.map((m) => m.name)).toEqual(files.map((f) => f.replace(/\.sql$/, '')));
    for (const file of files) {
      const step = REGISTRY_MIGRATIONS.find((m) => m.name === file.replace(/\.sql$/, ''));
      expect(step?.sql, `${file} as the module has it`).toBe(fs.readFileSync(path.join(dir, file), 'utf8'));
    }
  });

  it('every step is named in order and speaks SQL a project\'s database takes — no transaction of its own, no pragma', () => {
    const names = REGISTRY_MIGRATIONS.map((m) => m.name);
    expect([...names].sort()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('BEGIN');
      for (const step of REGISTRY_MIGRATIONS) {
        expect(step.sql, `${step.name} leaves connection settings to the object`).not.toMatch(/^\s*PRAGMA\b/im);
        // Trigger bodies also contain BEGIN. Execute inside the object's transaction so real
        // transaction control is rejected without mistaking a valid trigger for a nested one.
        db.exec(step.sql);
        expect(db.isTransaction, `${step.name} preserves the object's transaction`).toBe(true);
      }
      db.exec('ROLLBACK');
      expect(db.prepare('SELECT COUNT(*) AS n FROM sqlite_schema WHERE type = \'table\'').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

it('renames the operator project in place and adopts only original locked Workbench routes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    const step = REGISTRY_MIGRATIONS.findIndex(({ name }) => name === '0017_platform_project');
    for (const migration of REGISTRY_MIGRATIONS.slice(0, step)) db.exec(migration.sql);
    db.exec(`
      INSERT INTO projects(id, subdomain, namespace, status, mode, storage_prefix, created_at)
        VALUES('sys','cabinet','cabinet','active','shared','projects/sys/','initial');
      INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES('sys','common','Common','common','initial');
      INSERT INTO tile_palettes(id,brand,project_id,created_at) VALUES('pal_abc12345','@mosetta/cabinet','sys','initial');
      INSERT INTO palette_attachments(project_id,brand,attached_at) VALUES('sys','@mosetta/cabinet','initial');
      INSERT INTO users(id,via,login,created_at) VALUES('u','test','operator','initial');
      INSERT INTO identity_sessions(id,person_id,kind,grant_id,label,created_at,expires_at) VALUES('s','u','program','g','CI',1,99);
      INSERT INTO identity_grants(id,person_id,session_id,kind,audience,ceiling,issued_at,expires_at)
        VALUES('g','u','s','program','test','[{"projectId":"sys","permission":"@mosetta/cabinet.operate","scopeId":"*"},
          {"projectId":"other","permission":"@mosetta/cabinet.operate","scopeId":"*"}]',1,99);`);
    for (const [name, pattern, locked] of [
      ['workbench', '/workbench/{...rest}', 1],
      ['workbenchList', '/workbench/{kind}', 0],
      ['workbenchEditor', '/my-page', 1],
    ] as const) {
      db.prepare('INSERT INTO resource_ownership VALUES(\'sys\',?,\'pages\',?,?,\'common\',1,\'live\')').run(name, 'pages/' + name, name);
      db.prepare(`INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev,locked)
        VALUES('sys',?,'pages',?,1,2,?)`).run(name, name, locked);
      db.prepare('INSERT INTO project_content_versions VALUES(\'sys\',?,1,\'published\',\'blob\',\'sha\',?,\'{"root":"@mosetta/editor@1.2.3/page"}\',1)').run(name, pattern);
    }
    db.exec(REGISTRY_MIGRATIONS[step].sql);
    expect(db.prepare('SELECT id,subdomain,namespace,storage_prefix FROM projects').get())
      .toEqual({ id: 'sys', subdomain: 'platform', namespace: 'platform', storage_prefix: 'projects/sys/' });
    expect(db.prepare('SELECT id,brand FROM tile_palettes JOIN palette_attachments USING(brand)').get())
      .toEqual({ id: 'pal_abc12345', brand: '@mosetta/platform' });
    expect(db.prepare('SELECT name,palette_origin_json FROM project_content_entities WHERE palette_origin_json IS NOT NULL').all())
      .toEqual([{ name: 'workbench', palette_origin_json: '{"palette":"@mosetta/editor","version":"1.2.3","entry":"workbench"}' }]);
    expect(db.prepare('SELECT json_extract(value,\'$.permission\') AS permission FROM identity_grants, json_each(ceiling)').all())
      .toEqual([{ permission: '@mosetta/platform.operate' }, { permission: '@mosetta/cabinet.operate' }]);
    expect(() => db.exec('UPDATE projects SET subdomain=\'usurper\'')).toThrow('subdomain is immutable');
  } finally {
    db.close();
  }
});
