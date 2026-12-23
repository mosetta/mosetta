import { channel } from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { clusterOptions } from './cluster.mjs';
import { loadBinding } from './binary.mjs';
import { unsupportedHost } from './platform.mjs';

const scope = new AsyncLocalStorage();
const profile = channel('mosetta.sql.statement');

function validateName(name) {
  // Names map to filesystem components. Keep the same identity on case-insensitive hosts.
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(name)) {
    throw new TypeError('Invalid database name');
  }
}

function query(binding, name, sql, args, slot, strong) {
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0') || !Array.isArray(args)) {
    throw new TypeError('Expected one SQL statement and a positional argument array');
  }
  const start = profile.hasSubscribers ? performance.now() : undefined;
  const job = strong ? binding.query(name, sql, args, '', slot ?? null, true)
    : slot === undefined ? binding.query(name, sql, args) : binding.query(name, sql, args, '', slot);
  // Measure completion on the JS side. Keep the original operation and its rejection unchanged.
  if (start !== undefined) {
    const kind = name === 'default' ? (slot === undefined ? 'registry' : 'registrySession')
      : slot === undefined ? 'project' : sql === 'COMMIT' ? 'projectCommit' : 'projectSession';
    const end = () => profile.publish({ kind, ms: performance.now() - start });
    job.then(end, end);
  }
  return job;
}

// A lease lasts for exactly one callback. A fresh connection prevents state
// (temporary tables, PRAGMAs or a transaction) leaking to the next caller.
async function useSession(binding, name, slot, callback, strong, owner) {
  let open = true;
  let active;
  const session = Object.freeze({
    // Internal host continuation. Enter only this server's close guard while
    // preserving the request-specific async context of the new caller.
    runScoped(work) {
      if (!open || owner.closing()) throw new Error('SQL session closed');
      return scope.run(owner.pending, work);
    },
    // Internal to the VPS registry. Older native modules, SQLite, project
    // namespaces and replicas continue to use individual execute calls.
    ...(owner.primary && name === 'default' && typeof binding.registryReads === 'function' ? {
      async registryReads(items) {
        if (!open) throw new Error('SQL session closed');
        if (active) throw new Error('Await the previous SQL statement before starting another');
        const start = profile.hasSubscribers ? performance.now() : undefined;
        try {
          active = binding.registryReads(slot, items);
          return await active;
        } finally {
          active = undefined;
          if (start !== undefined) profile.publish({ kind: 'registryGroup', ms: performance.now() - start });
        }
      },
    } : {}),
    async execute(sql, args = []) {
      if (!open) throw new Error('SQL session closed');
      if (active) throw new Error('Await the previous SQL statement before starting another');
      try {
        active = query(binding, name, sql, args, slot, strong);
        return await active;
      } finally {
        active = undefined;
      }
    },
  });
  try {
    return await callback(session);
  } finally {
    open = false;
    try {
      if (active) await active;
    } finally {
      // A failed release may leave live transaction state in the native slot.
      // Quarantine it until restart, even when the originating callback failed.
      binding.release(slot);
      owner.free.add(slot);
    }
  }
}

function nativeServer({
  path, binary, sha256,
  listen: legacyListen = false, primaryPort: legacyPrimary = 0, shutdownTimeoutMs = 30_000,
  replication, compatibility, maxActiveNamespaces,
}) {
  const { listen, primaryPort, options } = clusterOptions({
    listen: legacyListen, primaryPort: legacyPrimary, replication, compatibility, maxActiveNamespaces,
  });
  if (!Number.isInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 0 || shutdownTimeoutMs > 0xffffffff) {
    throw new TypeError('Invalid shutdown timeout');
  }
  const binding = loadBinding(binary, sha256);
  const port = binding.start(resolve(path), primaryPort, listen, shutdownTimeoutMs, options);
  return { binding, primaryPort, port, engine: 'libsql' };
}

function chooseEngine({ engine = 'libsql', binary, sha256 }) {
  if (engine === 'sqlite' || engine === 'libsql') return engine;
  if (engine !== 'auto') throw new TypeError('Expected SQL engine libsql, sqlite or auto');
  // An override expresses intent to run native code, even on a custom platform.
  // Never recover from a broken installation or failed startup by changing engines.
  if (binary !== undefined || sha256 !== undefined ||
      process.env.MOSETTA_SQL_BINARY !== undefined || process.env.MOSETTA_SQL_SHA256 !== undefined) return 'libsql';
  return unsupportedHost() ? 'sqlite' : 'libsql';
}

export async function createServer(options = {}) {
  const { path } = options;
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new TypeError('SQL path required');
  if (chooseEngine(options) === 'libsql') return server(nativeServer(options));
  for (const [key, value] of Object.entries(options)) {
    if (key !== 'engine' && key !== 'path' && value !== undefined) {
      throw new TypeError(`SQL option ${key} is unavailable with the sqlite engine`);
    }
  }
  const { sqliteBinding } = await import('../sqlite/server.mjs');
  return server({ binding: sqliteBinding(resolve(path)), engine: 'sqlite', port: 0, primaryPort: 0 });
}

function server({ binding, port, primaryPort, engine }) {
  const free = new Set([0, 1, 2, 3, 4, 5, 6, 7]);
  const pending = new Set();
  const creating = new Set();
  let closing;
  const owner = { free, pending, primary: primaryPort === 0, closing: () => Boolean(closing) };

  function submit(operation) {
    if (closing) return Promise.reject(new Error('SQL server closed'));
    if (pending.size >= 128) return Promise.reject(new Error('SQL request limit reached'));
    // Register the operation before running any user callback.
    const job = Promise.resolve().then(operation);
    pending.add(job);
    const done = () => pending.delete(job);
    job.then(done, done);
    return job;
  }

  function database(name, { consistency = 'local' } = {}) {
    if (consistency !== 'local' && consistency !== 'primary') throw new TypeError('Invalid SQL consistency');
    const strong = consistency === 'primary' && primaryPort !== 0;
    validateName(name);
    return Object.freeze({
      execute(sql, args = []) {
        return submit(() => query(binding, name, sql, args, undefined, strong));
      },
      withSession(callback) {
        return submit(async () => {
          if (typeof callback !== 'function') throw new TypeError('Session callback required');
          const slot = free.values().next().value;
          if (slot === undefined) throw new Error('SQL session limit reached');
          free.delete(slot);
          return scope.run(pending, () => useSession(binding, name, slot, callback, strong, owner));
        });
      },
    });
  }

  return Object.freeze({
    engine,
    port,
    role: primaryPort ? 'replica' : 'primary',
    get alive() { return !closing && binding.health(); },
    database,
    createDatabase(name) {
      return submit(async () => {
        validateName(name);
        if (primaryPort) throw new Error('Create databases on the primary');
        if (creating.has(name)) throw new Error('Database creation in progress');
        creating.add(name);
        try {
          await binding.create(name);
          return database(name);
        } finally {
          creating.delete(name);
        }
      });
    },
    close() {
      if (scope.getStore() === pending) return Promise.reject(new Error('Close the server outside its session'));
      closing ??= Promise.allSettled([...pending]).then(() => {
        if (binding.stop() !== 0) throw new Error('SQL shutdown failed. Restart Node before reopening storage');
      });
      return closing;
    },
  });
}
