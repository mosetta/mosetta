// Ergonomic pure in-RAM build + runtime JS API for tests and local sandboxes.
// Builds inline project source maps via `@mosetta/build` + `OverlayMemoryFileSystem` (zero writes
// to disk) and serves them via `@mosetta/dev-runtime`'s `createMemoryDevRuntime` (zero TCP ports,
// zero temp directories, `:memory:` SQLite, in-RAM `NodeWorkerLoader`).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileSystem } from '../../../build/src/fileSystem.mjs';
import { MemoryFileSystem } from '../../../build/src/memoryFileSystem.mjs';
import { build } from '../../../build/src/build.mjs';
import { loadLockEdges } from '../../../build/src/scanner.mjs';
import { PackagesResolver } from '../../../build/src/packagesResolver.mjs';
import { frameworkResolutions } from '../../../cli/src/scanner.mjs';
import { createMemoryDevRuntime } from '../../../dev-runtime/src/dev-runtime.ts';
import { nodeBinding } from './buildBinding.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INTEGRATION_ROOT = path.resolve(HERE, '..', '..');
const TEXT_ENCODER = new TextEncoder();

let nextAppId = 1;
let cachedWorkspaceEdges = null;

function getWorkspaceEdges() {
  if (!cachedWorkspaceEdges) {
    const loaded = loadLockEdges(nodeBinding.fileSystem, INTEGRATION_ROOT);
    cachedWorkspaceEdges = loaded.edges;
  }
  return cachedWorkspaceEdges;
}

/**
 * Overlay FileSystem that serves every path under `virtualRoot` strictly from `MemoryFileSystem`
 * (zero disk access inside `virtualRoot`), while delegating read-only workspace lookups
 * (`pnpm-lock.yaml`, `node_modules/.pnpm/...`, `frameworkDir`) to `backing`.
 */
export class OverlayMemoryFileSystem extends FileSystem {
  constructor(virtualRoot, backing) {
    super();
    this.virtualRoot = path.resolve(virtualRoot);
    this.virtualPrefix = this.virtualRoot.endsWith(path.sep) ? this.virtualRoot : this.virtualRoot + path.sep;
    this.memory = new MemoryFileSystem();
    this.backing = backing;
  }

  isVirtual(file) {
    const abs = path.resolve(file);
    return abs === this.virtualRoot || abs.startsWith(this.virtualPrefix);
  }

  set(relPath, value) {
    const normalized = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const abs = path.join(this.virtualRoot, ...normalized.split('/'));
    const bytes = typeof value === 'string' ? TEXT_ENCODER.encode(value) : new Uint8Array(value);
    this.memory.set(abs, bytes);
  }

  readFile(file, encoding = null) {
    return this.isVirtual(file)
      ? this.memory.readFile(path.resolve(file), encoding)
      : this.backing.readFile(file, encoding);
  }

  exists(file) {
    return this.isVirtual(file)
      ? this.memory.exists(path.resolve(file))
      : this.backing.exists(file);
  }

  readDir(dir) {
    return this.isVirtual(dir)
      ? this.memory.readDir(path.resolve(dir))
      : this.backing.readDir(dir);
  }

  isDirectory(dir) {
    return this.isVirtual(dir)
      ? this.memory.isDirectory(path.resolve(dir))
      : this.backing.isDirectory(dir);
  }

  realPath(file) {
    return this.isVirtual(file)
      ? this.memory.realPath(path.resolve(file))
      : this.backing.realPath(file);
  }

  mtimeMs(file) {
    return this.isVirtual(file)
      ? this.memory.mtimeMs(path.resolve(file))
      : this.backing.mtimeMs(file);
  }
}

function normalizeEntries(files) {
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files ?? {});
  const map = new Map();
  for (const [rawKey, value] of entries) {
    const key = String(rawKey).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!key) continue;
    map.set(key, value);
  }
  return map;
}

/**
 * Builds an inline Mosetta project map (`{ 'tiles/...': '...', 'pages/...': '...' }`) completely
 * in RAM without writing sources or build outputs to disk.
 *
 * Auto-provides `mosetta.json` and `package.json` defaults when omitted.
 */
export async function buildInMemory(files, {
  brand = 'memapp',
  version = '0.0.1',
  mode = 'development',
  buildConfig,
  quiet = true,
} = {}) {
  const normalized = normalizeEntries(files);

  if (!normalized.has('mosetta.json')) {
    normalized.set('mosetta.json', JSON.stringify({ type: 'library', brand }));
  }
  if (!normalized.has('package.json')) {
    normalized.set('package.json', JSON.stringify({ name: `@memory/${brand}`, version, private: true }));
  }

  const parsedMosetta = JSON.parse(
    typeof normalized.get('mosetta.json') === 'string'
      ? normalized.get('mosetta.json')
      : new TextDecoder().decode(normalized.get('mosetta.json')),
  );
  const parsedPkg = JSON.parse(
    typeof normalized.get('package.json') === 'string'
      ? normalized.get('package.json')
      : new TextDecoder().decode(normalized.get('package.json')),
  );

  // Mount virtually beneath INTEGRATION_ROOT so workspace `pnpm-lock.yaml` edges apply cleanly
  // while never creating any directory or file on disk.
  const virtualRoot = path.join(INTEGRATION_ROOT, '__memory__', `app-${nextAppId++}`);
  const fileSystem = new OverlayMemoryFileSystem(virtualRoot, nodeBinding.fileSystem);
  for (const [relPath, value] of normalized) {
    fileSystem.set(relPath, value);
  }

  const edges = { ...getWorkspaceEdges() };
  // Inherit all workspace/integration-tests package edges at the virtual project root.
  const integrationEdges = edges[INTEGRATION_ROOT] ?? {};
  const workspaceRoot = path.resolve(INTEGRATION_ROOT, '..', '..');
  const rootEdges = edges[workspaceRoot] ?? {};
  edges[virtualRoot] = { ...rootEdges, ...integrationEdges };

  const resolver = new PackagesResolver({
    fileSystem,
    catalog: { edges, framework: frameworkResolutions() },
  });

  const result = await build(virtualRoot, {
    fileSystem,
    resolver,
    engine: nodeBinding.engine,
    frameworkDir: nodeBinding.frameworkDir,
    mode,
    buildConfig,
    quiet,
    log: quiet ? () => {} : undefined,
  });

  return {
    fs: result.fs,
    files: result.fs.files,
    brand: parsedMosetta.brand ?? brand,
    version: parsedPkg.version ?? version,
    virtualRoot,
    result,
  };
}

/**
 * Builds an inline Mosetta app in RAM and starts a pure in-RAM, zero-port `createMemoryDevRuntime`.
 *
 * Returns `{ origin, fetch, built, files, content, close }`:
 * - Zero fixture directories on disk
 * - Zero `dist/` or temp directories on disk
 * - Zero `.sqlite` files (`:memory:` SQLite)
 * - Zero TCP ports (`Request -> Response` in memory)
 */
export async function createMemoryApp(files, {
  brand = 'memapp',
  version = '0.0.1',
  mode = 'development',
  buildConfig,
  origin,
  limits,
  contentProfile,
  quiet = true,
} = {}) {
  const normalized = normalizeEntries(files);
  const built = await buildInMemory(normalized, { brand, version, mode, buildConfig, quiet });

  const content = new Map();
  for (const [key, value] of normalized) {
    if (
      key === 'config.json'
      || key.startsWith('pages/')
      || key.startsWith('prefabs/')
      || key.startsWith('media/')
      || key.startsWith('.mosetta/')
    ) {
      content.set(key, value);
    }
  }
  if (!content.has('config.json')) {
    content.set('config.json', JSON.stringify({ namespace: built.brand }));
  }

  const runtime = await createMemoryDevRuntime({
    files: built.fs.files,
    content,
    origin,
    limits,
    contentProfile,
  });

  return {
    origin: runtime.origin,
    fetch: runtime.fetch,
    built,
    files: runtime.files,
    content: runtime.content,
    close: runtime.close,
  };
}
