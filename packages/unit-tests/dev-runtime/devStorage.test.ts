import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMemoryBuildStore,
  createMemoryDevRuntime,
  createMemoryFetcher,
  createPrefixedMemoryFetcher,
  toMemoryFileMap,
} from '../../dev-runtime/src/dev-runtime';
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

describe('createMemoryFetcher & createPrefixedMemoryFetcher', () => {
  it('supports GET/HEAD file & directory JSON, PUT, recursive DELETE, and shared backing Map', async () => {
    const rawBytes = new Uint8Array([1, 2, 3]);
    const normalized = toMemoryFileMap({
      '/a\\b/': rawBytes,
      '///hello.txt': 'world',
    });
    rawBytes[0] = 99;
    expect(Array.from(normalized.get('a/b') ?? [])).toEqual([1, 2, 3]);
    expect(new TextDecoder().decode(normalized.get('hello.txt'))).toBe('world');

    const store = new Map<string, Uint8Array>();
    const root = createMemoryFetcher(store, { writable: true });
    const pages = createPrefixedMemoryFetcher(store, 'pages', { writable: true });
    const prefabs = createPrefixedMemoryFetcher(store, '/prefabs/', { writable: true });

    // Empty root directory always exists and lists [].
    const emptyRoot = await root.fetch('http://mem/');
    expect(emptyRoot.status).toBe(200);
    expect(emptyRoot.headers.get('content-type')).toContain('application/json');
    expect(await emptyRoot.json()).toEqual([]);

    const emptyPages = await pages.fetch('http://mem/');
    expect(emptyPages.status).toBe(200);
    expect(await emptyPages.json()).toEqual([]);

    // Missing file -> 404.
    expect((await pages.fetch('http://mem/missing.json')).status).toBe(404);

    // PUT via prefixed fetcher writes into shared backing Map at prefixed key.
    const pageBody = JSON.stringify({ live: 1 });
    const putRes = await pages.fetch('http://mem/home/page.json', {
      method: 'PUT',
      body: pageBody,
    });
    expect(putRes.status).toBe(200);
    expect(store.has('pages/home/page.json')).toBe(true);

    // GET file returns application/octet-stream with content-length & last-modified.
    const getRes = await pages.fetch('http://mem/home/page.json');
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(Number(getRes.headers.get('content-length'))).toBe(pageBody.length);
    expect(getRes.headers.get('last-modified')).toBeTruthy();
    expect(await getRes.json()).toEqual({ live: 1 });

    // HEAD returns metadata with empty body.
    const headRes = await pages.fetch('http://mem/home/page.json', { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get('content-length'))).toBe(pageBody.length);
    expect(await headRes.text()).toBe('');

    // Directory listing returns sorted immediate children matching createDiskFetcher.
    await pages.fetch('http://mem/readme.txt', { method: 'PUT', body: 'hello' });
    await prefabs.fetch('http://mem/hero/prefab.json', { method: 'PUT', body: '{}' });

    const pagesDir = await pages.fetch('http://mem/');
    expect(pagesDir.status).toBe(200);
    expect(pagesDir.headers.get('content-type')).toContain('application/json');
    expect(await pagesDir.json()).toEqual([
      { name: 'home', type: 'directory' },
      { name: 'readme.txt', type: 'file' },
    ]);

    const headDir = await root.fetch('http://mem/pages', { method: 'HEAD' });
    expect(headDir.status).toBe(200);
    expect(headDir.headers.get('content-type')).toContain('application/json');
    expect(Number(headDir.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await headDir.text()).toBe('');

    // Root view sees both prefixes as top-level directories.
    const rootDir = await root.fetch('http://mem/');
    expect(await rootDir.json()).toEqual([
      { name: 'pages', type: 'directory' },
      { name: 'prefabs', type: 'directory' },
    ]);

    // DELETE single file -> 204, second DELETE -> 404.
    expect((await pages.fetch('http://mem/readme.txt', { method: 'DELETE' })).status).toBe(204);
    expect((await pages.fetch('http://mem/readme.txt', { method: 'DELETE' })).status).toBe(404);

    // Recursive directory DELETE removes subtree without touching sibling prefixes.
    await pages.fetch('http://mem/home/versions/1.json', { method: 'PUT', body: '{"v":1}' });
    expect((await pages.fetch('http://mem/home', { method: 'DELETE' })).status).toBe(204);
    expect((await pages.fetch('http://mem/home/page.json')).status).toBe(404);
    expect((await pages.fetch('http://mem/home/versions/1.json')).status).toBe(404);
    expect(store.has('prefabs/hero/prefab.json')).toBe(true);
  });

  it('rejects traversal paths, root overwrite/delete, and writes on read-only fetcher', async () => {
    const ro = createMemoryFetcher({ 'ok.txt': 'hello' }, { writable: false });
    expect((await ro.fetch('http://mem/../etc/passwd')).status).toBe(400);
    expect((await ro.fetch('http://mem/%2e%2e/secret.txt')).status).toBe(400);
    expect((await ro.fetch('http://mem/foo%00bar')).status).toBe(400);
    expect((await ro.fetch('http://mem/./ok.txt')).status).toBe(400);
    expect((await ro.fetch('http://mem/a%5cb')).status).toBe(400);
    expect((await ro.fetch('http://mem/a.txt', { method: 'PUT', body: 'x' })).status).toBe(405);
    expect((await ro.fetch('http://mem/ok.txt', { method: 'DELETE' })).status).toBe(405);

    const rw = createMemoryFetcher(new Map<string, Uint8Array>(), { writable: true });
    expect((await rw.fetch('http://mem/', { method: 'PUT', body: 'x' })).status).toBe(400);
    expect((await rw.fetch('http://mem/', { method: 'DELETE' })).status).toBe(403);
  });
});

describe('createMemoryDevRuntime', () => {
  it('serves ping, normalized build artifacts, and in-memory S3 content/media with 0 disk I/O and 0 ports', async () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    const runtime = await createMemoryDevRuntime({
      files: {
        'public/app.js': 'console.log("hello-ram");',
        'private/secret.json': '{"ok":true}',
        'current/public/already-prefixed.txt': 'kept',
        'public/modules.json': '[]',
        'private/modules.json': '[]',
      },
      content: {
        'config.json': '{"namespace":"memtest"}',
        'pages/home/page.json': JSON.stringify({ live: 1, revisions: { 1: 'published' } }),
        'pages/home/versions/1.json': JSON.stringify({ pattern: '/', title: 'Home' }),
      },
    });
    try {
      expect(mkdirSpy).not.toHaveBeenCalled();

      // Health ping -> 204.
      const ping = await runtime.fetch('/__mosetta_ping__');
      expect(ping.status).toBe(204);

      // Build artifacts normalized from raw `public/...` & `private/...` to `current/...`,
      // while already-prefixed `current/...` keys stay intact.
      expect(runtime.files.has('current/public/app.js')).toBe(true);
      expect(runtime.files.has('current/private/secret.json')).toBe(true);
      expect(runtime.files.has('current/public/already-prefixed.txt')).toBe(true);

      const jsRes = await runtime.fetch('/app.js');
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('text/javascript');
      expect(await jsRes.text()).toBe('console.log("hello-ram");');

      const keptRes = await runtime.fetch('/already-prefixed.txt');
      expect(keptRes.status).toBe(200);
      expect(await keptRes.text()).toBe('kept');

      const privRes = await runtime.fetch('/private/secret.json');
      expect(privRes.status).toBe(200);
      expect(await privRes.json()).toEqual({ ok: true });

      // S3 content LIST & GET from in-memory content Map.
      const listRes = await runtime.fetch('/__mosetta_s3__/content/?prefix=pages/');
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { Contents: { Key: string }[] };
      expect(listed.Contents.map((c) => c.Key)).toContain('pages/home/page.json');

      const pageRes = await runtime.fetch('/__mosetta_s3__/content/pages/home/page.json');
      expect(pageRes.status).toBe(200);
      expect(await pageRes.json()).toEqual({ live: 1, revisions: { 1: 'published' } });

      // S3 media PUT writes into in-memory content Map and serves via GET /media/...
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const putMedia = await runtime.fetch('/__mosetta_s3__/public-code/media/hero.png', {
        method: 'PUT',
        body: pngBytes,
      });
      expect(putMedia.status).toBe(200);
      expect(Array.from(runtime.content.get('media/hero.png') ?? [])).toEqual([0x89, 0x50, 0x4e, 0x47]);

      const getMedia = await runtime.fetch('/media/hero.png');
      expect(getMedia.status).toBe(200);
      expect(getMedia.headers.get('content-type')).toBe('image/png');
      expect(Array.from(new Uint8Array(await getMedia.arrayBuffer()))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    } finally {
      await runtime.close();
      mkdirSpy.mockRestore();
    }
  });

  it('supports managed contentProfile defaulting stateDir to :memory: with 0 disk I/O', async () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    const bootstrap = 'b'.repeat(96);
    const runtime = await createMemoryDevRuntime({
      files: {
        'public/modules.json': '[]',
        'private/modules.json': '[]',
      },
      content: {
        'config.json': '{"namespace":"memtest"}',
      },
      contentProfile: {
        root: 'a'.repeat(64),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
      },
    });
    try {
      expect(mkdirSpy).not.toHaveBeenCalled();

      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
      expect(login.status).toBe(303);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      expect(cookie).toBeTruthy();

      const info = await runtime.fetch('/__mosetta__/project', {
        headers: { cookie, origin: runtime.origin },
      });
      expect(info.status).toBe(200);
      expect(mkdirSpy).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      mkdirSpy.mockRestore();
    }
  });

  it('executes a real server action inside NodeWorkerLoader backed by :memory: SQLite with 0 ports', async () => {
    const moduleId = '_ns_memtest_t_server_n_counter_v_1_0_0';
    const actionCode = `export default {
      async fetch(request, env) {
        const body = await request.json();
        await env.DATABASE.migrate([
          { name: '001_items', sql: 'CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);' },
        ]);
        await env.DATABASE.query('INSERT INTO items (label) VALUES (?)', [body.label]);
        const res = await env.DATABASE.query('SELECT id, label FROM items ORDER BY id', []);
        return Response.json({ rows: res.rows, count: res.rows.length });
      },
    };`;
    const integrity = `sha256-${crypto.createHash('sha256').update(actionCode, 'utf8').digest('base64')}`;

    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    const runtime = await createMemoryDevRuntime({
      files: {
        'public/modules.json': '[]',
        'private/modules.json': JSON.stringify([{ id: moduleId, dependencies: [], integrity }]),
        [`private/modules/${moduleId}/${moduleId}.js`]: actionCode,
      },
      content: {
        'config.json': '{"namespace":"memtest"}',
      },
    });
    try {
      expect(mkdirSpy).not.toHaveBeenCalled();

      const first = await runtime.fetch(`/api/server-action/${moduleId}/add`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'alpha' }),
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ rows: [[1, 'alpha']], count: 1 });

      const second = await runtime.fetch(`/api/server-action/${moduleId}/add`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'beta' }),
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        rows: [[1, 'alpha'], [2, 'beta']],
        count: 2,
      });
    } finally {
      await runtime.close();
      mkdirSpy.mockRestore();
    }
  }, 30_000);
});

describe('createMemoryBuildStore', () => {
  it('swaps build trees atomically, preserves unchanged last-modified, and wakes lock/SSE listeners immediately', async () => {
    const store = createMemoryBuildStore({
      'public/a.js': 'console.log("v1");',
      'public/keep.js': 'export const stable = 1;',
    });

    expect(store.files.has('current/public/a.js')).toBe(true);
    const keepHead1 = await store.fetcher.fetch('http://mem/current/public/keep.js', { method: 'HEAD' });
    const keepMtime1 = keepHead1.headers.get('last-modified');
    expect(keepMtime1).toBeTruthy();

    const second = store.publish({
      'public/a.js': 'console.log("v2");',
      'public/keep.js': 'export const stable = 1;',
    });
    expect(second).toEqual({ written: 1, unchanged: 1 });
    const keepHead2 = await store.fetcher.fetch('http://mem/current/public/keep.js', { method: 'HEAD' });
    expect(keepHead2.headers.get('last-modified')).toBe(keepMtime1);
    expect(await (await store.fetcher.fetch('http://mem/current/public/a.js')).text()).toBe('console.log("v2");');

    // Instant Promise lock gate (no polling delay).
    store.lock();
    expect(store.isLocked()).toBe(true);
    let unlocked = false;
    const waiting = store.waitUnlocked().then(() => {
      unlocked = true;
    });
    await Promise.resolve();
    expect(unlocked).toBe(false);
    store.unlock();
    await waiting;
    expect(unlocked).toBe(true);

    // Instant SSE push on status and reload events through createMemoryDevRuntime.
    const runtime = await createMemoryDevRuntime({ buildStore: store });
    try {
      const sseController = new AbortController();
      const sseRes = await runtime.fetch('/__mosetta__/reload', { signal: sseController.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      const firstChunk = await reader.read();
      expect(decoder.decode(firstChunk.value)).toContain('event: status\ndata: {"ok":true');

      store.report('build', 'missing ./foo');
      const errChunk = await reader.read();
      const errText = decoder.decode(errChunk.value);
      expect(errText).toContain('missing ./foo');
      expect(store.status().ok).toBe(false);
      expect(store.status().stamp).toMatch(/^[a-f0-9]{12}$/);

      store.report('build', null);
      const okChunk = await reader.read();
      expect(decoder.decode(okChunk.value)).toContain('"ok":true');

      store.bumpReload();
      const reloadChunk = await reader.read();
      expect(decoder.decode(reloadChunk.value)).toContain('data: reload');

      sseController.abort();
      await reader.cancel();
    } finally {
      await runtime.close();
    }
  });
});
