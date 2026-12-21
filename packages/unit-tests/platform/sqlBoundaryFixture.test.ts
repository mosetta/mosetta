import { DatabaseSync } from 'node:sqlite';
import { bindSqlite } from '@mosetta/sql/sqlite';
import { DatabaseCapability, ProjectAppDatabase } from '@mosetta/workerd/database';
import { describe, expect, it, onTestFinished } from 'vitest';
import { namespaceOf } from './sqlBoundaryFixture';

function fixture() {
  const internal = new DatabaseSync(':memory:');
  const app = new DatabaseSync(':memory:');
  onTestFinished(() => {
    internal.close();
    app.close();
  });
  const { sql, transaction } = bindSqlite(app);
  const db = new ProjectAppDatabase({ storage: { sql, transactionSync: transaction } }, {});
  const privateNamespace = namespaceOf(internal, 'alpha');
  const host = {
    PROJECT_INTERNAL_DATABASE: privateNamespace,
    PROJECT_DATABASE: {
      idFromName: (name: string) => 'app:' + name,
      get(id: unknown) {
        expect(id).toBe('app:alpha');
        return db;
      },
    },
  };
  return {
    service: privateNamespace.get(privateNamespace.idFromName('alpha')),
    grant: new DatabaseCapability({ props: { project: 'alpha' } }, host),
  };
}

describe('Cloudflare project SQL boundary', () => {
  it('pins the application grant to its own namespace, including migrations and batches', async () => {
    const { service, grant } = fixture();
    const migration = { name: 'first', sql: 'CREATE TABLE entries (id INTEGER PRIMARY KEY, label TEXT UNIQUE)' };
    expect(await service.migrate([migration])).toEqual(['first']);
    expect(await grant.migrate([migration])).toEqual(['first']);
    expect(await grant.migrate([migration])).toEqual([]);
    await service.query('INSERT INTO entries(label) VALUES (?)', ['private']);
    const [insert, read] = await grant.batch([
      { sql: 'INSERT INTO entries(label) VALUES (?)', params: ['application'] },
      { sql: 'SELECT id, label FROM entries', params: [] },
    ]);
    expect(insert).toMatchObject({ rowsWritten: 1, changes: 1, lastRowId: 1 });
    expect(read).toMatchObject({ columns: ['id', 'label'], rows: [[1, 'application']], rowsRead: 1, changes: 0 });
    expect((await service.query('SELECT label FROM entries', [])).rows).toEqual([['private']]);
  });

  it('rolls back failed schema changes, migration markers and batches', async () => {
    const { grant } = fixture();
    const step = { name: 'initial', sql: 'CREATE TABLE entries (id INTEGER PRIMARY KEY)' };
    expect(() => grant.migrate([step, { name: 'broken', sql: step.sql }])).toThrow();
    expect(await grant.migrate([step])).toEqual(['initial']);
    const insert = { sql: 'INSERT INTO entries(id) VALUES (?)', params: [1] };
    expect(() => grant.batch([insert, insert])).toThrow();
    expect((await grant.query('SELECT id FROM entries', [])).rows).toEqual([]);
  });
});
