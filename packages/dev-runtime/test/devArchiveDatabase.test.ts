import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { restoreDevArchiveDatabase } from '../src/devArchiveDatabase';

const encoder = new TextEncoder();
const guardedSqlite = typeof DatabaseSync.prototype.setAuthorizer === 'function';

it.skipIf(!guardedSqlite)('replays a normal sqld application dump without changing the enclosing profile', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosetta-archive-sql-'));
  try {
    const file = path.join(root, 'dev.sqlite');
    const dump = 'PRAGMA foreign_keys=OFF; BEGIN TRANSACTION; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1,\'Restored\'); COMMIT;';
    restoreDevArchiveDatabase(file, encoder.encode(dump));
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare('SELECT label FROM items').get()).toEqual({ label: 'Restored' });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it.skipIf(!guardedSqlite).each([
  ['another database', 'ATTACH DATABASE \':memory:\' AS other;'],
  ['arbitrary pragmas', 'PRAGMA writable_schema=ON;'],
  ['hosted platform tables', 'CREATE TABLE editor_resources (id INTEGER);'],
  ['unfinished transactions', 'BEGIN; CREATE TABLE items (id INTEGER);'],
])('rejects a dump with %s', (_label, sql) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosetta-archive-sql-'));
  try {
    expect(() => restoreDevArchiveDatabase(path.join(root, 'dev.sqlite'), encoder.encode(sql))).toThrow();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
