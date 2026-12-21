import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeProjectDatabase, NodeProjectDatabaseRegistry } from '../src/dev-runtime';

describe('NodeProjectDatabaseRegistry', () => {
  let directory: string;
  let databases: NodeProjectDatabaseRegistry;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-project-db-'));
    databases = new NodeProjectDatabaseRegistry(directory);
  });

  afterEach(() => {
    databases.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reopens existing development files in place with their migration history', async () => {
    const files = ['dev.sqlite', 'app-site.sqlite', 'internal-site.sqlite'];
    for (const file of files) {
      const old = new DatabaseSync(path.join(directory, file));
      try {
        old.exec(`
          PRAGMA journal_mode=WAL;
          CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
          INSERT INTO _mosetta_migrations VALUES ('init', '2026-01-01');
          CREATE TABLE items (value TEXT);
        `);
        old.prepare('INSERT INTO items VALUES (?)').run(file);
      } finally {
        old.close();
      }
    }
    const primary = new NodeProjectDatabase(directory);
    try {
      const handles = [primary, databases.app('site'), databases.internal('site')];
      for (const [index, database] of handles.entries()) {
        expect(await database.migrate([{ name: 'init', sql: 'DROP TABLE items' }])).toEqual([]);
        expect((await database.query('SELECT value FROM items', [])).rows).toEqual([[files[index]]]);
      }
    } finally {
      primary.close();
      databases.close();
    }
    expect(fs.readdirSync(directory).sort()).toEqual(files.sort());
  });

  it('closes both open databases and removes only the retired project files', async () => {
    const app = databases.app('site');
    const internal = databases.internal('site');
    const neighbor = databases.app('site-2');
    for (const db of [app, internal, neighbor]) {
      await db.query('CREATE TABLE orders (id INTEGER PRIMARY KEY); INSERT INTO orders VALUES (7)', []);
    }
    expect(databases.app('site')).toBe(app);
    fs.writeFileSync(path.join(directory, 'primary.sqlite'), 'registry');
    expect(fs.readdirSync(directory)).toEqual(expect.arrayContaining(['internal-site.sqlite', 'app-site.sqlite']));

    await databases.destroyProjectDatabases('site');
    await databases.destroyProjectDatabases('site');
    for (const handle of [app, internal]) await expect(handle.query('SELECT 1', [])).rejects.toThrow();
    expect(databases.app('site-2')).toBe(neighbor);
    expect((await neighbor.query('SELECT id FROM orders', [])).rows).toEqual([[7]]);
    databases.close();
    expect(fs.readdirSync(directory).sort()).toEqual(['app-site-2.sqlite', 'primary.sqlite']);
  });

  it('cleans up stale journals after restart and retries a partial disk failure', async () => {
    const appPath = path.join(directory, 'app-site.sqlite');
    fs.mkdirSync(appPath);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      fs.writeFileSync(path.join(directory, 'internal-site.sqlite' + suffix), 'stale');
    }
    await expect(databases.destroyProjectDatabases('site')).rejects.toMatchObject({ code: 'DATABASE_DELETE_FAILED' });
    expect(fs.readdirSync(directory)).toEqual(['app-site.sqlite']);
    fs.rmdirSync(appPath);
    fs.writeFileSync(appPath + '-wal', 'stale');
    await databases.destroyProjectDatabases('site');
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('rejects unsafe database names on open and delete', async () => {
    for (const id of ['', '../site', 'a/../primary', 'a\\..\\primary', 'SITE']) {
      expect(() => databases.app(id)).toThrow();
      await expect(databases.destroyProjectDatabases(id)).rejects.toMatchObject({ code: 'INVALID_SQL_PARAM' });
    }
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('evicts cached in-memory handles', async () => {
    databases = new NodeProjectDatabaseRegistry(':memory:');
    const old = databases.internal('site');
    await old.query('CREATE TABLE notes (id INTEGER)', []);
    await databases.destroyProjectDatabases('site');
    expect(databases.internal('site')).not.toBe(old);
    expect(databases.internal('site').listTables()).toEqual([]);
  });
});
