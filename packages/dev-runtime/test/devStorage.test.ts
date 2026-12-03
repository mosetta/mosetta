import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMemoryBuildStore,
  createMemoryDevRuntime,
  createMemoryFetcher,
  createNodeDevRuntime,
  createPrefixedMemoryFetcher,
  IntersectionLimitError,
  startDevServer,
  toMemoryFileMap,
} from '../src/dev-runtime';
import { devContentFailure } from '../src/devContent';
import { createDevSecrets, devSecretOf } from '../src/devSecrets';
import { createDiskFetcher } from '../src/diskFetcher';
import { NodeProjectDatabase, openNodeSqlStorage } from '../src/nodeSqlStorage';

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
    expect(devSecretOf({ '/@host': { X: 'secret' }, '/': { X: 'secret' } }, '@host', 'internal', 'X')).toBeNull();
    expect(devSecretOf({ '/@host/sub': { X: 'secret' }, '/': { X: 'secret' } }, '@host/sub', 'mod', 'X')).toBeNull();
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
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': '{"version":1,"palettes":{}}',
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
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': '{"version":1,"palettes":{}}',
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
    const moduleId = 'memtest@1.0.0/counter/server';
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
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': JSON.stringify({ version: 1, palettes: { memtest: { latest: '1.0.0', versions: ['1.0.0'] } } }),
        'private/memtest@1.0.0/manifest.json': JSON.stringify({
          version: 1,
          pkg: 'memtest',
          release: '1.0.0',
          entities: [{ id: moduleId, dependencies: [], integrity }],
        }),
        'private/memtest@1.0.0/counter/counter.server.mjs': actionCode,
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

  it('reports runtime limit errors into status().build with build precedence and auto-clears on publish()', () => {
    const store = createMemoryBuildStore({ 'public/a.js': 'export const a = 1;' });
    const events: string[] = [];
    const unsubscribe = store.subscribe((ev) => events.push(ev));

    expect(store.status()).toEqual({
      ok: true,
      build: null,
      typescript: null,
      runtime: null,
      stamp: '',
    });

    // Runtime error falls back into `build` so the dev overlay shows it immediately.
    store.report('runtime', 'CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
    expect(store.status().ok).toBe(false);
    expect(store.status().runtime).toBe('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
    expect(store.status().build).toBe('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
    const runtimeStamp = store.status().stamp;
    expect(runtimeStamp).toMatch(/^[a-f0-9]{12}$/);

    // Explicit build error takes precedence over runtime error in `status().build`.
    store.report('build', 'syntax error in app.ts');
    expect(store.status().ok).toBe(false);
    expect(store.status().build).toBe('syntax error in app.ts');
    expect(store.status().runtime).toBe('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
    expect(store.status().stamp).not.toBe(runtimeStamp);

    // Clearing build error while runtime error remains restores runtime error in `status().build`.
    store.report('build', null);
    expect(store.status().ok).toBe(false);
    expect(store.status().build).toBe('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
    expect(store.status().runtime).toBe('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');

    // Publishing a new build automatically clears runtime errors and notifies SSE listeners.
    const statusCountBeforePublish = events.filter((e) => e === 'status').length;
    store.publish({ 'public/a.js': 'export const a = 2;' });
    expect(store.status()).toEqual({
      ok: true,
      build: null,
      typescript: null,
      runtime: null,
      stamp: '',
    });
    expect(events.filter((e) => e === 'status').length).toBe(statusCountBeforePublish + 1);
    unsubscribe();
  });

  it('pushes CF ∩ VPS limit diagnostics into /__mosetta_dev__/status.json and supports in-RAM localOutbound loopback', async () => {
    // Verify devContentFailure formats IntersectionLimitError directly with x-mosetta-limit-code.
    const directRes = devContentFailure(new IntersectionLimitError('WALL_TIMEOUT', 'timed out'));
    expect(directRes.status).toBe(504);
    expect(directRes.headers.get('x-mosetta-limit-code')).toBe('WALL_TIMEOUT');
    expect(directRes.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(directRes.headers.get('cache-control')).toBe('no-store');
    const directBody = await directRes.text();
    expect(directBody).toContain('CF ∩ VPS runtime limit violation [WALL_TIMEOUT]');
    expect(directBody).toContain('How to fix:');

    const targetId = 'memtest@1.0.0/callee/server';
    const targetCode = `export default {
      async fetch(request) {
        const body = await request.json();
        return Response.json({ echoed: body.msg, from: 'in-ram-callee' });
      },
    };`;
    const targetIntegrity = `sha256-${crypto.createHash('sha256').update(targetCode, 'utf8').digest('base64')}`;

    const callerId = 'memtest@1.0.0/caller/server';
    const callerCode = `export default {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/env')) {
          return new Response(String(process.env.SECRET_API_KEY));
        }
        if (url.pathname.endsWith('/ssrf')) {
          const res = await fetch('http://169.254.169.254/latest/meta-data');
          return new Response(await res.text());
        }
        const loopbackRes = await fetch(url.origin + '/api/server-action/${targetId}/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ msg: 'hello-loopback' }),
        });
        return Response.json({ status: loopbackRes.status, data: await loopbackRes.json() });
      },
    };`;
    const callerIntegrity = `sha256-${crypto.createHash('sha256').update(callerCode, 'utf8').digest('base64')}`;

    const logged: string[] = [];
    const privIndex = JSON.stringify({ version: 1, palettes: { memtest: { latest: '1.0.0', versions: ['1.0.0'] } } });
    const privManifest = JSON.stringify({
      version: 1,
      pkg: 'memtest',
      release: '1.0.0',
      entities: [
        { id: targetId, dependencies: [], integrity: targetIntegrity },
        { id: callerId, dependencies: [], integrity: callerIntegrity },
      ],
    });
    const runtime = await createMemoryDevRuntime({
      files: {
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': privIndex,
        'private/memtest@1.0.0/manifest.json': privManifest,
        'private/memtest@1.0.0/callee/callee.server.mjs': targetCode,
        'private/memtest@1.0.0/caller/caller.server.mjs': callerCode,
      },
      content: {
        'config.json': '{"namespace":"memtest"}',
      },
      log: (line) => logged.push(line),
    });

    try {
      // 1. P1.3: in-RAM globalOutbound routes same-origin fetch() directly into state.localFetch (0 TCP ports).
      const loopbackRes = await runtime.fetch(`/api/server-action/${callerId}/call`, { method: 'POST' });
      expect(loopbackRes.status).toBe(200);
      expect(await loopbackRes.json()).toEqual({
        status: 200,
        data: { echoed: 'hello-loopback', from: 'in-ram-callee' },
      });

      // 2. P1.2: DISALLOWED_PROCESS_ENV pushes actionable diagnostic into /__mosetta_dev__/status.json.
      await runtime.fetch(`/api/server-action/${callerId}/env`, { method: 'POST' });
      const statusRes = await runtime.fetch('/__mosetta_dev__/status.json');
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        ok: boolean;
        build: string | null;
        runtime: string | null;
        stamp: string;
      };
      expect(statusJson.ok).toBe(false);
      expect(statusJson.runtime).toContain('CF ∩ VPS runtime limit violation [DISALLOWED_PROCESS_ENV]');
      expect(statusJson.runtime).toContain('How to fix:');
      expect(statusJson.runtime).toContain('SECRETS_TOKEN');
      expect(statusJson.build).toBe(statusJson.runtime);
      expect(logged.some((line) => line.includes('[DISALLOWED_PROCESS_ENV]'))).toBe(true);

      // Publishing clears the runtime overlay error.
      runtime.buildStore.publish({
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': privIndex,
        'private/memtest@1.0.0/manifest.json': privManifest,
        'private/memtest@1.0.0/callee/callee.server.mjs': targetCode,
        'private/memtest@1.0.0/caller/caller.server.mjs': callerCode,
      });
      const cleared = (await (await runtime.fetch('/__mosetta_dev__/status.json')).json()) as {
        ok: boolean;
        build: string | null;
        runtime: string | null;
      };
      expect(cleared.ok).toBe(true);
      expect(cleared.build).toBeNull();
      expect(cleared.runtime).toBeNull();

      // 3. P1.3 SSRF guard inside localOutbound rejects cloud metadata fetch & reports BLOCKED_INTERNAL_FETCH.
      await runtime.fetch(`/api/server-action/${callerId}/ssrf`, { method: 'POST' });
      const ssrfStatus = (await (await runtime.fetch('/__mosetta_dev__/status.json')).json()) as {
        ok: boolean;
        runtime: string | null;
      };
      expect(ssrfStatus.ok).toBe(false);
      expect(ssrfStatus.runtime).toContain('CF ∩ VPS runtime limit violation [BLOCKED_INTERNAL_FETCH]');
      expect(ssrfStatus.runtime).toContain('169.254.169.254');
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

describe('virtual locked /workbench, login guide, and devTools tile creator', () => {
  it('synthesizes virtual locked /workbench via S3, manifest, and published routes, and lets user eject override it', async () => {
    const store = createMemoryBuildStore({
      'public/index.json': JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.2.5', versions: ['0.2.5'] } } }),
      'public/@mosetta/editor@0.2.5/manifest.json': JSON.stringify({
        version: 1,
        pkg: '@mosetta/editor',
        release: '0.2.5',
        entities: [{ id: '@mosetta/editor@0.2.5/page/component', dependencies: [] }],
      }),
      'private/index.json': '{"version":1,"palettes":{}}',
    });
    const bootstrap = 'c'.repeat(96);
    const runtime = await createMemoryDevRuntime({
      buildStore: store,
      content: {
        'config.json': '{"namespace":"vwbtest"}',
      },
      contentProfile: {
        root: 'd'.repeat(64),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
      },
    });
    try {
      // S3 content: meta & doc synthesized without writing to content map.
      const metaRes = await runtime.fetch('/__mosetta_s3__/content/pages/workbench/page.json');
      expect(metaRes.status).toBe(200);
      expect(await metaRes.json()).toEqual({
        scopeId: 'common',
        accessVersion: 1,
        locked: true,
        live: 1,
        versions: { 1: 'published' },
      });
      const virtualTargetHeader = metaRes.headers.get('x-mosetta-resource-target');
      expect(virtualTargetHeader).toBeTruthy();

      const docRes = await runtime.fetch('/__mosetta_s3__/content/pages/workbench/versions/1.json');
      expect(docRes.status).toBe(200);
      const doc = (await docRes.json()) as { id: string; pattern: string; reference: string };
      expect(doc.id).toBe('workbench');
      expect(doc.pattern).toBe('/workbench/{...rest}');
      expect(doc.reference).toBe('@mosetta/editor@0.2.5/page');

      // Public published listing & immutable doc endpoint include virtual workbench.
      const published = (await (await runtime.fetch('/__mosetta__/pages/published/')).json()) as string[];
      expect(published).toContain('%2Fworkbench%2F%7B...rest%7D~workbench~1');

      const s3Published = (await (await runtime.fetch('/__mosetta_s3__/content/?prefix=pages/published/')).json()) as {
        Contents: { Key: string }[];
      };
      expect(s3Published.Contents.map((c) => c.Key)).toContain('pages/published/%2Fworkbench%2F%7B...rest%7D~workbench~1');

      const publicDocRes = await runtime.fetch('/__mosetta__/pages/workbench/1.json');
      expect(publicDocRes.status).toBe(200);
      expect(publicDocRes.headers.get('cache-control')).toContain('immutable');
      expect((await publicDocRes.json() as { reference: string }).reference).toBe('@mosetta/editor@0.2.5/page');

      // Manifest includes virtual workbench route & roots.
      const manifestRes = await runtime.fetch('/__mosetta_s3__/content/manifest.json');
      expect(manifestRes.status).toBe(200);
      const manifest = (await manifestRes.json()) as {
        routes: { name: string; pattern: string; rev: number; blob: string }[];
        roots: { pages?: Record<string, unknown> };
      };
      expect(manifest.routes).toContainEqual({
        name: 'workbench',
        pattern: '/workbench/{...rest}',
        rev: 1,
        blob: 'pages/workbench/versions/1.json',
      });
      expect(manifest.roots.pages?.workbench).toBeTruthy();
      expect(runtime.content.has('pages/workbench/page.json')).toBe(false);

      // Rebuilding index.json with a newer editor version refreshes virtual workbench automatically.
      store.publish({
        'public/index.json': JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.3.0', versions: ['0.3.0'] } } }),
        'public/@mosetta/editor@0.3.0/manifest.json': JSON.stringify({
          version: 1,
          pkg: '@mosetta/editor',
          release: '0.3.0',
          entities: [{ id: '@mosetta/editor@0.3.0/page/component', dependencies: [] }],
        }),
        'private/index.json': '{"version":1,"palettes":{}}',
      });
      const updatedDoc = (await (await runtime.fetch('/__mosetta_s3__/content/pages/workbench/versions/1.json')).json()) as {
        reference: string;
      };
      expect(updatedDoc.reference).toBe('@mosetta/editor@0.3.0/page');

      // Typed content mutations reject create & delete on virtual workbench with LOCKED.
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const createRes = await runtime.fetch('/__mosetta__/content/commands', {
        method: 'POST',
        headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'create',
          input: {
            kind: 'pages',
            name: 'workbench',
            scopeId: 'common',
            document: { id: 'workbench', reference: 'app@0.0.1/main', pattern: '/workbench', children: [] },
          },
        }),
      });
      expect(createRes.status).toBe(200);
      expect(await createRes.json()).toEqual({ ok: false, code: 'LOCKED' });

      const deleteRes = await runtime.fetch('/__mosetta__/content/commands', {
        method: 'POST',
        headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'delete',
          input: { target: JSON.parse(virtualTargetHeader!) },
        }),
      });
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toEqual({ ok: false, code: 'LOCKED' });

      // User-provided pages/workbench/ overrides virtual workbench completely (non-managed runtime check).
      const customRuntime = await createMemoryDevRuntime({
        files: {
          'public/index.json': JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.2.5', versions: ['0.2.5'] } } }),
          'public/@mosetta/editor@0.2.5/manifest.json': JSON.stringify({
            version: 1,
            pkg: '@mosetta/editor',
            release: '0.2.5',
            entities: [{ id: '@mosetta/editor@0.2.5/page/component', dependencies: [] }],
          }),
          'private/index.json': '{"version":1,"palettes":{}}',
        },
        content: {
          'config.json': '{"namespace":"customwb"}',
          'pages/workbench/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, locked: false, live: 1, versions: { 1: 'published' } }),
          'pages/workbench/versions/1.json': JSON.stringify({
            id: 'workbench',
            reference: 'custom@0.0.1/wb',
            pattern: '/custom-wb/{...rest}',
            children: [],
          }),
        },
      });
      try {
        const userMeta = (await (await customRuntime.fetch('/__mosetta_s3__/content/pages/workbench/page.json')).json()) as {
          locked: boolean;
        };
        expect(userMeta.locked).toBe(false);
        const userDoc = (await (await customRuntime.fetch('/__mosetta_s3__/content/pages/workbench/versions/1.json')).json()) as {
          pattern: string;
          reference: string;
        };
        expect(userDoc.pattern).toBe('/custom-wb/{...rest}');
        expect(userDoc.reference).toBe('custom@0.0.1/wb');
        const userManifest = (await (await customRuntime.fetch('/__mosetta_s3__/content/manifest.json')).json()) as {
          routes: { name: string; pattern: string }[];
        };
        expect(userManifest.routes.find((r) => r.name === 'workbench')?.pattern).toBe('/custom-wb/{...rest}');
      } finally {
        await customRuntime.close();
      }
    } finally {
      await runtime.close();
    }
  });

  it('returns 401 HTML login guide for unauthenticated browser requests to /workbench', async () => {
    const bootstrap = 'e'.repeat(96);
    const runtime = await createMemoryDevRuntime({
      files: {
        'public/index.json': '{"version":1,"palettes":{}}',
        'private/index.json': '{"version":1,"palettes":{}}',
      },
      content: { 'config.json': '{"namespace":"guidetest"}' },
      contentProfile: {
        root: 'f'.repeat(64),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
      },
    });
    try {
      const unauth = await runtime.fetch('/workbench', {
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get('content-type')).toContain('text/html');
      const html = await unauth.text();
      expect(html).toContain('Mosetta Local Workbench');
      expect(html).toContain('.mosetta/content-profile/developer-login.url');
      expect(html).toContain('mosetta dev --open');

      const nested = await runtime.fetch('/workbench/palettes', {
        headers: { accept: 'text/html', cookie: 'mosetta_dev_session=forged' },
      });
      expect(nested.status).toBe(401);
      expect(nested.headers.get('content-type')).toContain('text/html');

      // Once signed in, the login guide is bypassed even on top-level navigation (`Sec-Fetch-Site: none`).
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const authed = await runtime.fetch('/workbench', {
        headers: { accept: 'text/html', cookie, 'sec-fetch-site': 'none' },
      });
      expect(authed.status).not.toBe(401);
    } finally {
      await runtime.close();
    }
  });

  it('exposes devTools in /__mosetta__/dev/info only when authenticated with appRoot and creates tiles via POST /__mosetta_dev__/tiles', async () => {
    const appRoot = makeTempDir('mosetta-dev-tiles-');
    fs.writeFileSync(
      path.join(appRoot, 'package.json'),
      JSON.stringify({
        name: '@acme/demo',
        version: '0.1.0',
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'Acme Demo' },
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(appRoot, 'config.json'), JSON.stringify({ namespace: '@acme/demo' }), 'utf8');

    const bootstrap = '1'.repeat(96);
    const buildStore = createMemoryBuildStore({
      'public/index.json': '{"version":1,"palettes":{}}',
      'private/index.json': '{"version":1,"palettes":{}}',
    });

    // In-memory runtime without appRoot never exposes devTools even when authenticated.
    const memRuntime = await createMemoryDevRuntime({
      origin: 'http://127.0.0.1:4100',
      files: { 'public/index.json': '{"version":1,"palettes":{}}', 'private/index.json': '{"version":1,"palettes":{}}' },
      content: { 'config.json': '{"namespace":"mem"}' },
      contentProfile: {
        root: '2'.repeat(64),
        bootstrap: '3'.repeat(96),
        expiresAtMs: Date.now() + 60_000,
      },
    });
    try {
      const memLogin = await memRuntime.fetch(`/__mosetta__/dev/session?key=${'3'.repeat(96)}`, { redirect: 'manual' });
      const memCookie = memLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
      const memInfo = await memRuntime.fetch('/__mosetta__/dev/info', {
        headers: { cookie: memCookie, 'sec-fetch-site': 'same-origin' },
      });
      expect(memInfo.status).toBe(200);
      expect(await memInfo.json()).toEqual({});
    } finally {
      await memRuntime.close();
    }

    // Disk-backed Node dev runtime on loopback advertises devTools only when authenticated.
    const runtime = await createNodeDevRuntime({
      origin: 'http://127.0.0.1:4101',
      appRoot,
      buildStore,
      contentProfile: {
        root: '4'.repeat(64),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
        stateDir: ':memory:',
      },
    });
    try {
      // Unauthenticated GET /__mosetta__/dev/info omits devTools.
      const unauthInfo = await runtime.fetch('/__mosetta__/dev/info');
      expect(unauthInfo.status).toBe(200);
      expect(await unauthInfo.json()).toEqual({});

      // Unauthenticated POST /__mosetta_dev__/tiles -> 403.
      const unauthPost = await runtime.fetch('/__mosetta_dev__/tiles', {
        method: 'POST',
        headers: { origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'pricingCard' }),
      });
      expect(unauthPost.status).toBe(403);
      expect(await unauthPost.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

      // Authenticate developer session.
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
      expect(login.status).toBe(303);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

      // Authenticated GET /__mosetta__/dev/info exposes devTools.
      const authedInfo = await runtime.fetch('/__mosetta__/dev/info', {
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
      });
      expect(authedInfo.status).toBe(200);
      expect(await authedInfo.json()).toEqual({
        devTools: {
          createTile: '/__mosetta_dev__/tiles',
          projectRoot: appRoot,
        },
      });

      // Cross-origin CSRF attempt (missing/foreign Origin) -> 403 even with valid cookie.
      const csrfPost = await runtime.fetch('/__mosetta_dev__/tiles', {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'pricingCard' }),
      });
      expect(csrfPost.status).toBe(403);

      // Invalid tile name -> 400.
      const badName = await runtime.fetch('/__mosetta_dev__/tiles', {
        method: 'POST',
        headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Pricing-Card' }),
      });
      expect(badName.status).toBe(400);
      expect(await badName.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });

      // Valid tile creation -> 201 and files written to disk.
      const created = await runtime.fetch('/__mosetta_dev__/tiles', {
        method: 'POST',
        headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'pricingCard',
          ui: true,
          settings: true,
          server: true,
          styles: true,
          description: 'Pricing comparison card',
        }),
      });
      expect(created.status).toBe(201);
      const createdBody = (await created.json()) as {
        ok: boolean;
        name: string;
        files: string[];
        absolutePaths: string[];
      };
      expect(createdBody.ok).toBe(true);
      expect(createdBody.name).toBe('pricingCard');
      expect(createdBody.files).toEqual(expect.arrayContaining([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.settings.ts',
        'tiles/pricingCard/pricingCardCommon.ts',
        'tiles/pricingCard/pricingCard.server.ts',
        'tiles/pricingCard/pricingCard.styles.css',
      ]));
      for (const absPath of createdBody.absolutePaths) {
        expect(fs.existsSync(absPath)).toBe(true);
      }
      const updatedPkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
        exports: Record<string, string>;
      };
      expect(updatedPkg.exports['./pricingCard']).toBe('./tiles/pricingCard/pricingCard.component.tsx');

      // Duplicate tile -> 409 ALREADY_EXISTS.
      const duplicate = await runtime.fetch('/__mosetta_dev__/tiles', {
        method: 'POST',
        headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'pricingCard' }),
      });
      expect(duplicate.status).toBe(409);
      const dupBody = (await duplicate.json()) as { error: { code: string; existing: string[] } };
      expect(dupBody.error.code).toBe('ALREADY_EXISTS');
      expect(dupBody.error.existing.length).toBeGreaterThan(0);
    } finally {
      await runtime.close();
    }
  });

  it('serves scoped <pkg>@<ver>/<tile>/<tileBase>.<facet>.(js|css) and deps/ over ephemeral HTTP while blocking private <tileBase>.server.mjs and traversal', async () => {
    const appRoot = makeTempDir('mosetta-dev-http-');
    const buildStore = createMemoryBuildStore({
      'public/index.json': '{"version":1,"palettes":{}}',
      'private/index.json': '{"version":1,"palettes":{}}',
      'public/@acme/ui@1.2.3/forms/button/button.component.js': 'export const ok = true;\n',
      'public/@acme/ui@1.2.3/forms/button/button.styles.css': '.btn { color: red; }\n',
      'public/deps/@acme/helper@0.1.0/format.js': 'export const fmt = (v) => v;\n',
      'private/@acme/ui@1.2.3/forms/button/button.server.mjs': 'export default {};\n',
    });

    const server = await startDevServer({
      port: 0,
      appRoot,
      contentRoot: appRoot,
      buildStore,
      log: () => {},
    });
    try {
      expect(server.port).toBeGreaterThan(0);
      expect(server.port).not.toBe(3000);

      const jsRes = await fetch(`${server.origin}/@acme/ui@1.2.3/forms/button/button.component.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('text/javascript');
      expect(await jsRes.text()).toContain('export const ok = true');

      const cssRes = await fetch(`${server.origin}/@acme/ui@1.2.3/forms/button/button.styles.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');

      const depRes = await fetch(`${server.origin}/deps/@acme/helper@0.1.0/format.js`);
      expect(depRes.status).toBe(200);

      expect((await fetch(`${server.origin}/@acme/ui@1.2.3/forms/button/button.server.mjs`)).status).toBe(404);
      expect([400, 404]).toContain((await fetch(`${server.origin}/%2e%2e/private/server.mjs`)).status);
    } finally {
      await server.close();
    }
  });
});
