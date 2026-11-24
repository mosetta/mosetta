import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDevSecrets, devSecretOf } from '../../dev-runtime/src/devSecrets';
import { createDiskFetcher } from '../../dev-runtime/src/diskFetcher';
import { NodeProjectDatabase, openNodeSqlStorage } from '../../dev-runtime/src/nodeSqlStorage';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mosetta-dev-storage-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('openNodeSqlStorage', () => {
  it('supports multi-statement DDL, typed parameters, rowsWritten, and one()/toArray()', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'nested', 'state.sqlite');
    const storage = openNodeSqlStorage(dbPath);
    try {
      storage.sql.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          active INTEGER NOT NULL,
          note TEXT,
          blob BLOB
        );
        CREATE INDEX idx_items_name ON items(name);
      `);

      const bytes = new Uint8Array([1, 2, 3, 4]);
      const inserted = storage.sql.exec(
        'INSERT INTO items (name, active, note, blob) VALUES (?, ?, ?, ?)',
        'alpha',
        true,
        null,
        bytes,
      );
      expect(inserted.rowsWritten).toBe(1);
      expect(inserted.toArray()).toEqual([]);

      const returning = storage.sql.exec<{ id: number; name: string }>(
        'INSERT INTO items (name, active, note, blob) VALUES (?, ?, ?, ?) RETURNING id, name',
        'beta',
        false,
        'hi',
        bytes.buffer,
      );
      expect(returning.rowsWritten).toBe(1);
      expect(returning.one()).toEqual({ id: 2, name: 'beta' });

      const all = storage.sql.exec<{ name: string; active: number; note: string | null }>(
        'SELECT name, active, note FROM items ORDER BY id',
      ).toArray();
      expect(all).toEqual([
        { name: 'alpha', active: 1, note: null },
        { name: 'beta', active: 0, note: 'hi' },
      ]);

      expect(() => storage.sql.exec('SELECT * FROM items WHERE name = ?', 'missing').one()).toThrow();
    } finally {
      storage.close();
    }

    // Reopen file-backed WAL database and verify persistence.
    const reopened = openNodeSqlStorage(dbPath);
    try {
      const count = reopened.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM items').one();
      expect(count.c).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it('commits and rolls back top-level and nested savepoint transactions', () => {
    const storage = openNodeSqlStorage(':memory:');
    try {
      storage.sql.exec('CREATE TABLE log (v TEXT NOT NULL)');

      // Top-level commit.
      storage.transaction(() => {
        storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'outer-commit');
      });
      expect(storage.sql.exec<{ v: string }>('SELECT v FROM log').toArray()).toEqual([{ v: 'outer-commit' }]);

      // Top-level rollback.
      expect(() => {
        storage.transaction(() => {
          storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'outer-rollback');
          throw new Error('boom');
        });
      }).toThrow('boom');
      expect(storage.sql.exec<{ v: string }>('SELECT v FROM log').toArray()).toEqual([{ v: 'outer-commit' }]);

      // Nested savepoint: inner throws and is caught, outer commits.
      storage.transaction(() => {
        storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'keep-me');
        try {
          storage.transaction(() => {
            storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'discard-inner');
            throw new Error('inner-fail');
          });
        } catch {
          // Expected inner rollback.
        }
        storage.transaction(() => {
          storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'keep-inner');
        });
      });
      expect(storage.sql.exec<{ v: string }>('SELECT v FROM log ORDER BY rowid').toArray()).toEqual([
        { v: 'outer-commit' },
        { v: 'keep-me' },
        { v: 'keep-inner' },
      ]);

      // Nested savepoint: inner commits, outer throws -> everything in outer rolls back.
      const runNestedThenFail = () => {
        storage.transaction(() => {
          storage.transaction(() => {
            storage.sql.exec('INSERT INTO log (v) VALUES (?)', 'inner-then-outer-fail');
          });
          throw new Error('outer-fail');
        });
      };
      expect(runNestedThenFail).toThrow('outer-fail');
      expect(storage.sql.exec<{ v: string }>('SELECT v FROM log ORDER BY rowid').toArray()).toHaveLength(3);
    } finally {
      storage.close();
    }
  });
});

describe('NodeProjectDatabase', () => {
  it('implements query(), batch(), migrate(), listTables(), and reset()', async () => {
    const dir = makeTempDir();
    const db = new NodeProjectDatabase(dir);
    try {
      const appliedFirst = await db.migrate([
        { name: '001_users', sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);' },
        { name: '002_posts', sql: 'CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL);' },
      ]);
      expect(appliedFirst).toEqual(['001_users', '002_posts']);

      // Re-running migrations is idempotent.
      const appliedSecond = await db.migrate([
        { name: '001_users', sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY);' },
        { name: '002_posts', sql: 'CREATE TABLE posts (id INTEGER PRIMARY KEY);' },
        { name: '003_tags', sql: 'CREATE TABLE tags (name TEXT PRIMARY KEY);' },
      ]);
      expect(appliedSecond).toEqual(['003_tags']);

      const ins = await db.query('INSERT INTO users (name) VALUES (?)', ['Alice']);
      expect(ins.changes).toBe(1);
      expect(ins.lastRowId).toBe(1);
      expect(ins.rowsWritten).toBe(1);

      const sel = await db.query('SELECT id, name FROM users WHERE id = ?', [1]);
      expect(sel.columns).toEqual(['id', 'name']);
      expect(sel.rows).toEqual([[1, 'Alice']]);
      expect(sel.rowsRead).toBe(1);
      expect(sel.changes).toBe(0);

      // Atomic batch commit.
      const batched = await db.batch([
        { sql: 'INSERT INTO users (name) VALUES (?)', params: ['Bob'] },
        { sql: 'SELECT COUNT(*) AS total FROM users', params: [] },
      ]);
      expect(batched[0].changes).toBe(1);
      expect(batched[1].rows).toEqual([[2]]);

      // Atomic batch rollback on UNIQUE constraint violation.
      await expect(db.batch([
        { sql: 'INSERT INTO users (name) VALUES (?)', params: ['Charlie'] },
        { sql: 'INSERT INTO users (name) VALUES (?)', params: ['Alice'] },
      ])).rejects.toThrow();
      const afterRollback = await db.query('SELECT COUNT(*) AS total FROM users', []);
      expect(afterRollback.rows).toEqual([[2]]);

      expect(db.listTables()).toEqual(['_mosetta_migrations', 'posts', 'tags', 'users']);
      db.reset();
      expect(db.listTables()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('rejects legacy internal tables when businessOnly is enabled', async () => {
    const dir = makeTempDir();
    const seed = new NodeProjectDatabase(dir);
    await seed.query('CREATE TABLE editor_resources (id TEXT PRIMARY KEY)', []);
    seed.close();

    const guarded = new NodeProjectDatabase(dir, { businessOnly: true });
    try {
      await expect(guarded.query('SELECT 1', [])).rejects.toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
      await expect(guarded.batch([{ sql: 'SELECT 1', params: [] }])).rejects.toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
      await expect(guarded.migrate([])).rejects.toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
    } finally {
      guarded.close();
    }
  });
});

describe('createDiskFetcher', () => {
  it('supports GET file, HEAD, GET directory JSON listing, PUT atomic write, and DELETE', async () => {
    const dir = makeTempDir();
    const disk = createDiskFetcher(dir, { writable: true });

    // Missing file -> 404.
    expect((await disk.fetch('http://disk/missing.json')).status).toBe(404);

    // PUT creates parent directories and writes atomically.
    const putRes = await disk.fetch('http://disk/pages/home/page.json', {
      method: 'PUT',
      body: JSON.stringify({ live: 1 }),
    });
    expect(putRes.ok).toBe(true);

    // GET file returns application/octet-stream with content-length & last-modified.
    const getRes = await disk.fetch('http://disk/pages/home/page.json');
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(Number(getRes.headers.get('content-length'))).toBeGreaterThan(0);
    expect(getRes.headers.get('last-modified')).toBeTruthy();
    expect(await getRes.json()).toEqual({ live: 1 });

    // HEAD returns metadata and empty body.
    const headRes = await disk.fetch('http://disk/pages/home/page.json', { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get('content-length'))).toBe(JSON.stringify({ live: 1 }).length);
    expect(await headRes.text()).toBe('');

    // GET directory returns sorted JSON entries matching workerd disk service.
    await disk.fetch('http://disk/pages/readme.txt', { method: 'PUT', body: 'hello' });
    const dirRes = await disk.fetch('http://disk/pages/');
    expect(dirRes.status).toBe(200);
    expect(dirRes.headers.get('content-type')).toContain('application/json');
    expect(await dirRes.json()).toEqual([
      { name: 'home', type: 'directory' },
      { name: 'readme.txt', type: 'file' },
    ]);

    // DELETE single file -> 204, second DELETE -> 404.
    expect((await disk.fetch('http://disk/pages/readme.txt', { method: 'DELETE' })).status).toBe(204);
    expect((await disk.fetch('http://disk/pages/readme.txt', { method: 'DELETE' })).status).toBe(404);

    // Recursive directory DELETE (used when deleting content entities).
    expect((await disk.fetch('http://disk/pages/home', { method: 'DELETE' })).status).toBe(204);
    expect((await disk.fetch('http://disk/pages/home/page.json')).status).toBe(404);
  });

  it('rejects path traversal, symlinks outside root, and writes on read-only fetcher', async () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir('mosetta-outside-');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'top-secret');
    fs.symlinkSync(outsideFile, path.join(dir, 'escape.txt'));

    const ro = createDiskFetcher(dir, { writable: false });
    expect((await ro.fetch('http://disk/../etc/passwd')).status).toBe(400);
    expect((await ro.fetch('http://disk/%2e%2e/secret.txt')).status).toBe(400);
    expect((await ro.fetch('http://disk/foo%00bar')).status).toBe(400);
    expect((await ro.fetch('http://disk/escape.txt')).status).toBe(403);
    expect((await ro.fetch('http://disk/a.txt', { method: 'PUT', body: 'x' })).status).toBe(405);
    expect((await ro.fetch('http://disk/a.txt', { method: 'DELETE' })).status).toBe(405);
  });
});

describe('createDevSecrets', () => {
  it('resolves narrowest scope, reloads on disk edits, and validates secret names', async () => {
    const dir = makeTempDir();
    const secretsFile = path.join(dir, 'secrets.json');
    fs.writeFileSync(secretsFile, JSON.stringify({
      '/': { A: 'root', B: 'root-b' },
      '/acme': { B: 'ns-b', C: 'ns-c' },
      '/acme/mail': { C: 'mod-c' },
    }));

    expect(devSecretOf({ '/': { X: '1' } }, 'acme', 'mail', 'X')).toBe('1');
    const reader = createDevSecrets(dir, { namespace: 'acme', module: 'mail' });
    expect(await reader.get('A')).toBe('root');
    expect(await reader.get('B')).toBe('ns-b');
    expect(await reader.get('C')).toBe('mod-c');
    expect(await reader.get('MISSING')).toBeNull();
    await expect(reader.get('bad-name')).rejects.toThrow('UPPER_SNAKE_CASE');

    // Immediate live reload on disk edit.
    fs.writeFileSync(secretsFile, JSON.stringify({ '/': { A: 'updated' } }));
    expect(await reader.get('A')).toBe('updated');
  });
});
