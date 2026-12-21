import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { NodeProjectDatabase } from '../../dev-runtime/src/nodeSqlStorage';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-dev-db-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return (businessOnly = true) => new NodeProjectDatabase(dir, { businessOnly });
}

describe('local app SQL conservation gate', () => {
  it('retains the existing business namespace and its rows when no internal history exists', async () => {
    const open = fixture();
    const app = open();
    try {
      await app.query('CREATE TABLE user_records(id INTEGER PRIMARY KEY, value TEXT)', []);
      await app.query('INSERT INTO user_records VALUES(1,?)', ['Conserved business row']);
    } finally {
      app.close();
    }
    const reopened = open();
    try {
      expect((await reopened.query('SELECT value FROM user_records', [])).rows).toEqual([['Conserved business row']]);
    } finally {
      reopened.close();
    }
  });
  it('denies every module SQL operation on a mixed legacy file before user SQL runs and preserves all rows', async () => {
    const open = fixture();
    const legacy = open(false);
    try {
      await legacy.batch([
        { sql: 'CREATE TABLE user_records(value TEXT)', params: [] },
        { sql: 'INSERT INTO user_records VALUES(?)', params: ['business'] },
        { sql: 'CREATE TABLE editor_resources(value TEXT)', params: [] },
        { sql: 'INSERT INTO editor_resources VALUES(?)', params: ['private legacy'] },
      ]);
      const app = open();
      try {
        const code = 'LOCAL_DATABASE_INVENTORY_REQUIRED';
        await expect(app.query('SELECT * FROM editor_resources', [])).rejects.toThrow(code);
        await expect(app.query('DROP TABLE editor_resources', [])).rejects.toThrow(code);
        await expect(app.batch([{ sql: 'DROP TABLE editor_resources', params: [] }])).rejects.toThrow(code);
        await expect(app.migrate([{ name: 'fake', sql: 'DROP TABLE editor_resources' }])).rejects.toThrow(code);
      } finally {
        app.close();
      }
      expect((await legacy.query('SELECT value FROM user_records', [])).rows).toEqual([['business']]);
      expect((await legacy.query('SELECT value FROM editor_resources', [])).rows).toEqual([['private legacy']]);
      expect((await legacy.query('PRAGMA integrity_check', [])).rows).toEqual([['ok']]);
    } finally {
      legacy.close();
    }
  });
});
