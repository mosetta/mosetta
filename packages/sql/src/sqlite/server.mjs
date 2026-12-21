import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, execute } from './connection.mjs';

function claim(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const marker = join(root, '.mosetta-role');
  // The native owner creates the same file exclusively. A concurrent first
  // start, torn marker, pre-existing native directory or transfer must fail.
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a real SQLite directory');
  const names = readdirSync(root);
  if (!names.length) {
    writeFileSync(marker, 'sqlite\n', { flag: 'wx', mode: 0o600, flush: true });
    return;
  }
  if (!names.includes('.mosetta-role') || names.includes('.mosetta-fenced') ||
      !lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== 'sqlite\n') {
    throw new Error('SQLite requires an empty directory or an existing SQLite server directory');
  }
}

function existing(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error('Missing or linked SQLite database');
  return connect(file);
}

export function sqliteBinding(root) {
  claim(root);
  const sessions = new Map();
  // Prefix all names, including Windows reserved device names like CON.
  const file = name => join(root, 'db-' + name + '.sqlite');
  return {
    health: () => true,
    stop: () => 0,
    create(name) {
      const path = file(name);
      closeSync(openSync(path, 'wx', 0o600));
      connect(path, true).close();
    },
    async query(name, sql, args, _unused, slot) {
      const db = sessions.get(slot) ?? existing(file(name));
      if (slot !== undefined) sessions.set(slot, db);
      try {
        return execute(db, sql, args, true);
      } finally {
        if (slot === undefined) db.close();
      }
    },
    release(slot) {
      const db = sessions.get(slot);
      sessions.delete(slot);
      // Closing a connection rolls back any uncommitted transaction, even if
      // the callback threw or left its last command unawaited.
      db?.close();
    },
  };
}
