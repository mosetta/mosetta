// The registry's schema twice: the plain SQL files wrangler applies to D1, and the module a host
// applies to a project's database (ADR-0087). A new migration is a new file and a new entry — this
// keeps anybody from forgetting one of the two.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/tenancy';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tenancy', 'migrations');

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
