/**
 * Build environment port: file system, READ-ONLY.
 *
 * The name is literal: the port answers exactly the questions about files. Package resolution
 * is not part of it — that is a separate abstraction (`PackagesResolver`) ON TOP of the port:
 * it needs files, but is itself policy over the package catalog, not an environment capability.
 * Pure math — `node:path` and `node:crypto` — is deliberately outside the port: both modules
 * exist in workerd under `nodejs_compat`, and wrapping them would breed an abstraction with no
 * second implementation.
 *
 * The port ONLY READS: no writes, no execution. This is not tidiness but a property —
 * the build isolate has no capability to change anything; artifacts leave as the return value.
 *
 * The contract is deliberately SYNCHRONOUS on reads: both rollup and postcss call these
 * operations from their synchronous places. A network implementation is not hindered — it
 * arrives with an already-warmed slice (the plan knows the closure in advance) instead of
 * fetching each file at call time.
 */
export class FileSystem {
  /** Read a source file. `encoding: 'utf8'` → string, otherwise binary (Uint8Array-compatible). */
  readFile(_file, _encoding = null) {
    throw new Error('FileSystem.readFile is not implemented');
  }

  /** Read + parse JSON. The default is expressed via readFile — implementations need not override. */
  readJson(file) {
    return JSON.parse(this.readFile(file, 'utf8'));
  }

  exists(_file) {
    throw new Error('FileSystem.exists is not implemented');
  }

  /** Directory listing as [{ name, isDirectory }]. */
  readDir(_dir) {
    throw new Error('FileSystem.readDir is not implemented');
  }

  /**
   * Is this a directory. Needed by the resolver: `exists` does not tell a file from a directory,
   * and the difference matters — with both `foo.js` and `foo/` present, node picks the FILE.
   * The answer must be SELF-SUFFICIENT, not derived from other calls (spike lesson: on a
   * case-insensitive FS `exists('src/Router')` answers for the `router/` directory, and a
   * derivation from the file map diverges from the truth).
   */
  isDirectory(dir) {
    try {
      this.readDir(dir);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Canonical path of a file. On node this is symlink dereferencing (pnpm workspace layout);
   * for a graph implementation it is identity: package identity is baked into the id, symlinks
   * do not exist.
   */
  realPath(_file) {
    throw new Error('FileSystem.realPath is not implemented');
  }

  /** Mtime in milliseconds, or null when the file is missing. Needed by freshness-validated caches. */
  mtimeMs(_file) {
    throw new Error('FileSystem.mtimeMs is not implemented');
  }

}

function memoResult(map, key, compute) {
  let entry = map.get(key);
  if (!entry) {
    try {
      entry = { ok: true, value: compute() };
    } catch (error) {
      entry = { ok: false, error };
    }
    map.set(key, entry);
  }
  if (!entry.ok) throw entry.error;
  return entry.value;
}

/**
 * Per-build read-only snapshot over any `FileSystem` port.
 *
 * A multi-tile palette frequently probes and reads the same shared files, symlinks, and
 * `package.json` manifests hundreds of thousands of times during one `build()`. Wrapping the port
 * for the duration of a single `build()` eliminates redundant OS syscalls and repeated `JSON.parse`
 * calls while staying completely fresh across subsequent `dev` rebuilds (discarded on return).
 */
export class SnapshotFileSystem extends FileSystem {
  #inner;
  #exists = new Map();
  #isDir = new Map();
  #realPath = new Map();
  #readDir = new Map();
  #readFile = new Map();
  #readJson = new Map();
  #mtimeMs = new Map();

  constructor(inner) {
    super();
    this.#inner = inner instanceof SnapshotFileSystem ? inner.#inner : inner;
  }

  exists(file) {
    if (this.#exists.has(file)) return this.#exists.get(file);
    const value = this.#inner.exists(file);
    this.#exists.set(file, value);
    return value;
  }

  isDirectory(dir) {
    if (this.#isDir.has(dir)) return this.#isDir.get(dir);
    const value = this.#inner.isDirectory(dir);
    this.#isDir.set(dir, value);
    return value;
  }

  realPath(file) {
    return memoResult(this.#realPath, file, () => this.#inner.realPath(file));
  }

  readDir(dir) {
    return memoResult(this.#readDir, dir, () => this.#inner.readDir(dir));
  }

  /**
   * @param {string} file
   * @param {string | null} [encoding]
   */
  readFile(file, encoding = null) {
    const key = `${encoding ?? ''}\0${file}`;
    return memoResult(this.#readFile, key, () => this.#inner.readFile(file, encoding));
  }

  readJson(file) {
    return memoResult(this.#readJson, file, () => JSON.parse(this.readFile(file, 'utf8')));
  }

  mtimeMs(file) {
    if (this.#mtimeMs.has(file)) return this.#mtimeMs.get(file);
    const value = this.#inner.mtimeMs(file);
    this.#mtimeMs.set(file, value);
    return value;
  }
}

/**
 * Create a fresh per-build snapshot wrapping `fileSystem`.
 *
 * @template T
 * @param {T} fileSystem
 * @returns {SnapshotFileSystem}
 */
export function snapshotFileSystem(fileSystem) {
  return new SnapshotFileSystem(fileSystem);
}
