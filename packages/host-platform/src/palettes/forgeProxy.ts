import {
  isValidNpmPackageName,
  lockMatchesPackageJson,
  parseSemver,
  resolvePnpmLockV9,
  selectBestVersion,
} from '@mosetta/browser-forge/lock';
import type { INpmAbbreviatedMetadata } from '@mosetta/browser-forge/lock';
import { writeTar } from '@mosetta/tar';
import { frameworkVersionsOf } from './paletteRelease';
import type { IFrameworkVersions } from './paletteRelease';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const IMMUTABLE_HEADERS = { 'cache-control': 'public, max-age=31536000, immutable' } as const;

const FRAMEWORK_BUNDLE_KEY_RE = /^fw-([0-9]+\.[0-9]+\.[0-9]+)_r-([0-9]+\.[0-9]+\.[0-9]+)(?:_ui-([0-9]+\.[0-9]+\.[0-9]+))?\.tar$/;
const NPM_TARBALL_PATH_RE = /^\/v1\/forge\/npm\/(.+)\/([^/]+)\.tgz$/;
const FRAMEWORK_BUNDLE_PATH_RE = /^\/v1\/forge\/framework\/([^/]+)$/;

/** Core `@mosetta/*` packages packed into every fixed framework mega-bundle. */
const FRAMEWORK_PACKAGES: readonly string[] = [
  '@mosetta/content',
  '@mosetta/core',
  '@mosetta/di',
  '@mosetta/identity',
  '@mosetta/react',
  '@mosetta/router',
  '@mosetta/runtime',
  '@mosetta/server',
  '@mosetta/server-action',
  '@mosetta/settings',
  '@mosetta/stores',
  '@mosetta/tar',
  '@mosetta/ui',
  '@mosetta/build',
];

/** Provider-neutral cache port for immutable npm tarballs and lazy framework mega-bundles (R2/S3/Edge/Memory). */
export interface IForgeArtifactCache {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

/** Narrow persistent object-store handle compatible with `@mosetta/stores` S3/R2 connectors. */
export interface IForgePersistentStore {
  get(key: string): Promise<Response>;
  put(key: string, body: Uint8Array | ArrayBuffer, options?: { readonly contentType?: string }): Promise<Response>;
}

export interface IForgeProxyOptions {
  readonly cache?: IForgeArtifactCache | null;
  readonly registryUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

const inFlight = new Map<string, Promise<Uint8Array | null>>();

function dedupeInFlight(key: string, work: () => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = work().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

/** Deterministic key for the fixed framework mega-bundle (`fw-<fw>_r-<react>[_ui-<uiKit>].tar`). */
export function frameworkBundleKeyOf(versions: IFrameworkVersions): string {
  return `fw-${versions.framework}_r-${versions.react}${versions.uiKit ? `_ui-${versions.uiKit}` : ''}.tar`;
}

/** Parses and validates a framework bundle key back into exact versions; null when malformed. */
export function parseFrameworkBundleKey(key: string): IFrameworkVersions | null {
  const m = FRAMEWORK_BUNDLE_KEY_RE.exec(key);
  if (!m) return null;
  return { framework: m[1], react: m[2], uiKit: m[3] ?? null };
}

/** Parses `/v1/forge/npm/<encodedName>/<version>.tgz` into validated `{ name, version }`, or null. */
export function parseNpmTarballRoute(pathname: string): { readonly name: string; readonly version: string } | null {
  const m = NPM_TARBALL_PATH_RE.exec(pathname);
  if (!m) return null;
  let name: string;
  let version: string;
  try {
    name = decodeURIComponent(m[1]);
    version = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (!isValidNpmPackageName(name) || !parseSemver(version)) return null;
  return { name, version };
}

/** Parses `/v1/forge/framework/<key>` into validated versions + key, or null. */
export function parseFrameworkBundleRoute(pathname: string): { readonly key: string; readonly versions: IFrameworkVersions } | null {
  const m = FRAMEWORK_BUNDLE_PATH_RE.exec(pathname);
  if (!m) return null;
  const key = m[1];
  const versions = parseFrameworkBundleKey(key);
  return versions ? { key, versions } : null;
}

/** Default bounded in-memory + Web Cache API (`caches.default` when present) cache for immutable forge artifacts. */
export function createDefaultForgeCache(maxMemoryEntries = 64): IForgeArtifactCache {
  const memory = new Map<string, Uint8Array>();
  const edgeCache = (): { match(req: Request): Promise<Response | undefined>; put(req: Request, res: Response): Promise<void> } | null => {
    const c = (globalThis as unknown as { caches?: { default?: { match(req: Request): Promise<Response | undefined>; put(req: Request, res: Response): Promise<void> } } }).caches?.default;
    return c ?? null;
  };
  const edgeReq = (key: string): Request => new Request(`https://mosetta-forge.internal/${encodeURIComponent(key)}`);

  return {
    async get(key) {
      const hit = memory.get(key);
      if (hit) return hit;
      const edge = edgeCache();
      if (!edge) return null;
      const matched = await edge.match(edgeReq(key));
      if (!matched) return null;
      const bytes = new Uint8Array(await matched.arrayBuffer());
      if (memory.size >= maxMemoryEntries) {
        const oldest = memory.keys().next().value;
        if (oldest !== undefined) memory.delete(oldest);
      }
      memory.set(key, bytes);
      return bytes;
    },
    async put(key, bytes, contentType) {
      if (memory.size >= maxMemoryEntries) {
        const oldest = memory.keys().next().value;
        if (oldest !== undefined) memory.delete(oldest);
      }
      memory.set(key, bytes);
      const edge = edgeCache();
      if (!edge) return;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await edge.put(edgeReq(key), new Response(copy, {
        headers: { 'content-type': contentType, ...IMMUTABLE_HEADERS },
      }));
    },
  };
}

/**
 * Three-tier provider-neutral proxy cache:
 *   L1: bounded in-memory LRU
 *   L2: Web Cache API (`caches.default`, when available)
 *   L3: persistent object store (R2 / S3 / MinIO via `@mosetta/stores`)
 */
export function createStoreForgeCache(
  store: IForgePersistentStore,
  { prefix = 'forge-cache/', maxMemoryEntries = 64 }: { readonly prefix?: string; readonly maxMemoryEntries?: number } = {},
): IForgeArtifactCache {
  const base = createDefaultForgeCache(maxMemoryEntries);
  const normPrefix = prefix.replace(/^\/+/, '');
  const storeKey = (key: string): string => `${normPrefix}${key.replace(/^\/+/, '')}`;

  return {
    async get(key) {
      const fast = await base.get(key);
      if (fast) return fast;
      try {
        const res = await store.get(storeKey(key));
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
        await base.put(key, bytes, contentType);
        return bytes;
      } catch {
        return null;
      }
    },
    async put(key, bytes, contentType) {
      await base.put(key, bytes, contentType);
      try {
        await store.put(storeKey(key), bytes, { contentType });
      } catch {
        // persistent store write failure degrades to L1/L2 without breaking the request
      }
    },
  };
}

function npmTarballUrlOf(registryBase: string, name: string, version: string): string {
  const shortName = name.includes('/') ? name.split('/')[1] : name;
  return `${registryBase}/${name}/-/${shortName}-${version}.tgz`;
}

async function fetchMetadata(registryBase: string, name: string, fetchImpl: typeof fetch): Promise<INpmAbbreviatedMetadata | null> {
  const encoded = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const res = await fetchImpl(`${registryBase}/${encoded}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`npm metadata ${name}: HTTP ${res.status}`);
  return await res.json() as INpmAbbreviatedMetadata;
}

async function fetchCachedTarball(
  name: string,
  version: string,
  cache: IForgeArtifactCache,
  registryBase: string,
  fetchImpl: typeof fetch,
): Promise<Uint8Array | null> {
  const cacheKey = `npm/${name}@${version}.tgz`;
  const hit = await cache.get(cacheKey);
  if (hit) return hit;

  return dedupeInFlight(`${registryBase}|${cacheKey}`, async () => {
    const secondCheck = await cache.get(cacheKey);
    if (secondCheck) return secondCheck;
    const upstream = await fetchImpl(npmTarballUrlOf(registryBase, name, version));
    if (upstream.status === 404) return null;
    if (!upstream.ok) throw new Error(`npm tarball ${name}@${version}: HTTP ${upstream.status}`);
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    await cache.put(cacheKey, bytes, 'application/gzip');
    return bytes;
  });
}

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/**
 * Authorized per-package npm tarball proxy (`GET /v1/forge/npm/<name>/<version>.tgz`).
 * Caches immutable `.tgz` tarballs in `options.cache` and serves them with `immutable` headers.
 */
export async function serveForgeNpmTarball(pathname: string, options: IForgeProxyOptions = {}): Promise<Response> {
  const parsed = parseNpmTarballRoute(pathname);
  if (!parsed) return jsonResponse(400, { error: { code: 'BAD_PACKAGE', message: 'invalid npm package name or version' } });

  const cache = options.cache ?? createDefaultForgeCache();
  const registryBase = (options.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));

  try {
    const bytes = await fetchCachedTarball(parsed.name, parsed.version, cache, registryBase, fetchImpl);
    if (!bytes) return jsonResponse(404, { error: { code: 'NOT_FOUND', message: `${parsed.name}@${parsed.version} not found` } });
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Response(copy, {
      status: 200,
      headers: { 'content-type': 'application/gzip', ...IMMUTABLE_HEADERS },
    });
  } catch (e) {
    return jsonResponse(502, { error: { code: 'UPSTREAM', message: String((e as Error)?.message ?? e) } });
  }
}

/**
 * Lazily assembles and caches the fixed framework mega-bundle (`GET /v1/forge/framework/<key>.tar`):
 * fetches the exact `@mosetta/*` + `react` + `react-dom` + `@types/react` + `@types/react-dom` + `csstype`
 * tarballs, concatenates them without re-compression into an uncompressed tar (`<name>@<ver>.tgz` entries),
 * caches in `options.cache`, and serves `immutable`.
 */
export async function serveForgeFrameworkBundle(pathname: string, options: IForgeProxyOptions = {}): Promise<Response> {
  const parsed = parseFrameworkBundleRoute(pathname);
  if (!parsed) return jsonResponse(400, { error: { code: 'BAD_BUNDLE_KEY', message: 'invalid framework bundle key' } });

  const cache = options.cache ?? createDefaultForgeCache();
  const cacheKey = `framework/${parsed.key}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    const copy = new Uint8Array(cached.byteLength);
    copy.set(cached);
    return new Response(copy, {
      status: 200,
      headers: { 'content-type': 'application/x-tar', ...IMMUTABLE_HEADERS },
    });
  }

  const registryBase = (options.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const { framework, react, uiKit } = parsed.versions;

  try {
    const targets: { name: string; version: string }[] = [
      ...FRAMEWORK_PACKAGES.map((name) => ({ name, version: framework })),
      ...(uiKit ? [{ name: '@mosetta/ui-kit-react', version: uiKit }] : []),
      { name: 'react', version: react },
      { name: 'react-dom', version: react },
    ];

    // Resolve matching @types/react, @types/react-dom, csstype, systemjs, and zod for runtime + TS
    const reactMajor = parseSemver(react)?.major ?? 19;
    const extraRanges: [string, string][] = [
      ['@types/react', `^${reactMajor}`],
      ['@types/react-dom', `^${reactMajor}`],
      ['csstype', '^3'],
      ['systemjs', '^6'],
      ['zod', '^3'],
    ];
    const resolvedExtras = await Promise.all(extraRanges.map(async ([name, range]) => {
      const meta = await fetchMetadata(registryBase, name, fetchImpl);
      const version = meta ? selectBestVersion(meta, range) : null;
      return version ? { name, version } : null;
    }));
    for (const item of resolvedExtras) {
      if (item) targets.push(item);
    }

    const tarBytes = await dedupeInFlight(`${registryBase}|${cacheKey}`, async () => {
      const existing = await cache.get(cacheKey);
      if (existing) return existing;
      const entries = (await Promise.all(targets.map(async ({ name, version }) => {
        const bytes = await fetchCachedTarball(name, version, cache, registryBase, fetchImpl);
        return bytes ? { name: `${name}@${version}.tgz`, data: bytes } : null;
      }))).filter((entry): entry is { name: string; data: Uint8Array } => entry !== null);

      if (!entries.length) return null;
      const assembled = writeTar(entries);
      await cache.put(cacheKey, assembled, 'application/x-tar');
      return assembled;
    });

    if (!tarBytes) {
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'no framework packages found in registry' } });
    }
    const copy = new Uint8Array(tarBytes.byteLength);
    copy.set(tarBytes);
    return new Response(copy, {
      status: 200,
      headers: { 'content-type': 'application/x-tar', ...IMMUTABLE_HEADERS },
    });
  } catch (e) {
    return jsonResponse(502, { error: { code: 'UPSTREAM', message: String((e as Error)?.message ?? e) } });
  }
}

/**
 * Lightweight pure-JS lockfile resolver for `POST /v1/palettes/<brand>/lock`.
 * Returns immediately when the existing `pnpm-lock.yaml` already covers `package.json`, or resolves
 * against abbreviated npm metadata and signals `{ ok: false, fallback: true }` on exotic specifiers.
 */
export async function resolvePaletteLockFiles(
  files: Readonly<Record<string, string>>,
  options: IForgeProxyOptions = {},
): Promise<
  | { readonly ok: true; readonly changed: boolean; readonly lockYaml: string; readonly packageCount: number }
  | { readonly ok: false; readonly fallback: true; readonly reason: string }
  | { readonly ok: false; readonly fallback: false; readonly error: string }
> {
  const packageJson = files['package.json'];
  if (!packageJson) return { ok: false, fallback: false, error: 'palette sources have no package.json' };
  const existingLock = files['pnpm-lock.yaml'] ?? null;
  if (existingLock && lockMatchesPackageJson(packageJson, existingLock)) {
    return { ok: true, changed: false, lockYaml: existingLock, packageCount: 0 };
  }

  const registryBase = (options.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const res = await resolvePnpmLockV9({
    packageJson,
    existingLock,
    registryUrl: registryBase,
    fetchMetadata: (name) => fetchMetadata(registryBase, name, fetchImpl),
  });
  if (!res.ok) return res;
  return { ok: true, changed: true, lockYaml: res.lockYaml, packageCount: res.packageCount };
}

/** Builds the metadata payload for `GET /v1/palettes/<brand>/released`. */
export function releasedMetadataOf(brand: string, released: readonly string[], nextVer: string): {
  readonly ok: true;
  readonly brand: string;
  readonly released: readonly string[];
  readonly nextVersion: string;
  readonly frameworkVersions: IFrameworkVersions | null;
  readonly frameworkBundleKey: string | null;
} {
  const frameworkVersions = frameworkVersionsOf(released);
  return {
    ok: true,
    brand,
    released,
    nextVersion: nextVer,
    frameworkVersions,
    frameworkBundleKey: frameworkVersions ? frameworkBundleKeyOf(frameworkVersions) : null,
  };
}
