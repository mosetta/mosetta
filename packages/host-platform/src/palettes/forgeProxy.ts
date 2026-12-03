import {
  isValidNpmPackageName,
  lockMatchesPackageJson,
  parseSemver,
  resolvePnpmLockV9,
  selectBestVersion,
} from '@mosetta/browser-forge/lock';
import type { INpmAbbreviatedMetadata } from '@mosetta/browser-forge/lock';
import { Errors } from '@mosetta/core';
import { writeTar } from '@mosetta/tar';
import { HostPlatformUnavailableError } from '../errors';
import { createDefaultForgeCache, dedupeInFlight, immutableResponse } from './forgeCache';
import type { IForgeArtifactCache, IForgePersistentStore } from './forgeCache';
import { frameworkVersionsOf } from './paletteRelease';
import type { IFrameworkVersions } from './paletteRelease';

export { createDefaultForgeCache, createStoreForgeCache } from './forgeCache';
export type { IForgeArtifactCache, IForgePersistentStore };

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const FRAMEWORK_BUNDLE_KEY_RE = /^fw-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)_r-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:_ui-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?))?\.tar$/;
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

export interface IForgeProxyOptions {
  readonly cache?: IForgeArtifactCache | null;
  readonly registryUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface IResolvedProxyContext {
  readonly cache: IForgeArtifactCache;
  readonly registryBase: string;
  readonly fetchImpl: typeof fetch;
}

function resolveProxyContext(options: IForgeProxyOptions): IResolvedProxyContext {
  return {
    cache: options.cache ?? createDefaultForgeCache(),
    registryBase: (options.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, ''),
    fetchImpl: options.fetchImpl ?? ((input, init) => fetch(input, init)),
  };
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
    // fallback: malformed percent-encoding fails route parsing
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
  if (!res.ok) throw new HostPlatformUnavailableError(`npm metadata ${name}: HTTP ${res.status}`);
  return await res.json() as INpmAbbreviatedMetadata;
}

async function fetchCachedTarball(
  target: { readonly name: string; readonly version: string },
  ctx: IResolvedProxyContext,
): Promise<Uint8Array | null> {
  const cacheKey = `npm/${target.name}@${target.version}.tgz`;
  const hit = await ctx.cache.get(cacheKey);
  if (hit) return hit;

  return dedupeInFlight(`${ctx.registryBase}|${cacheKey}`, async () => {
    const secondCheck = await ctx.cache.get(cacheKey);
    if (secondCheck) return secondCheck;
    const upstream = await ctx.fetchImpl(npmTarballUrlOf(ctx.registryBase, target.name, target.version));
    if (upstream.status === 404) return null;
    if (!upstream.ok) throw new HostPlatformUnavailableError(`npm tarball ${target.name}@${target.version}: HTTP ${upstream.status}`);
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    await ctx.cache.put(cacheKey, bytes, 'application/gzip');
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

  const ctx = resolveProxyContext(options);
  try {
    const bytes = await fetchCachedTarball(parsed, ctx);
    if (!bytes) return jsonResponse(404, { error: { code: 'NOT_FOUND', message: `${parsed.name}@${parsed.version} not found` } });
    return immutableResponse(bytes, 'application/gzip');
  } catch (caught) {
    return jsonResponse(502, { error: { code: 'UPSTREAM', message: Errors.toError(caught).message } });
  }
}

async function resolveFrameworkTargets(
  versions: IFrameworkVersions,
  ctx: IResolvedProxyContext,
): Promise<{ readonly name: string; readonly version: string }[]> {
  const { framework, react, uiKit } = versions;
  const targets: { name: string; version: string }[] = [
    ...FRAMEWORK_PACKAGES.map((name) => ({ name, version: framework })),
    ...(uiKit ? [{ name: '@mosetta/ui-kit-react', version: uiKit }] : []),
    { name: 'react', version: react },
    { name: 'react-dom', version: react },
  ];
  // Resolve matching @types/react, @types/react-dom, csstype, and zod for runtime + TS
  const reactMajor = parseSemver(react)?.major ?? 19;
  const extraRanges: [string, string][] = [
    ['@types/react', `^${reactMajor}`],
    ['@types/react-dom', `^${reactMajor}`],
    ['csstype', '^3'],
    ['zod', '^3'],
  ];
  const resolvedExtras = await Promise.all(extraRanges.map(async ([name, range]) => {
    const meta = await fetchMetadata(ctx.registryBase, name, ctx.fetchImpl);
    const version = meta ? selectBestVersion(meta, range) : null;
    return version ? { name, version } : null;
  }));
  for (const item of resolvedExtras) {
    if (item) targets.push(item);
  }
  return targets;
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

  const ctx = resolveProxyContext(options);
  const cacheKey = `framework/${parsed.key}`;
  const cached = await ctx.cache.get(cacheKey);
  if (cached) return immutableResponse(cached, 'application/x-tar');

  try {
    const targets = await resolveFrameworkTargets(parsed.versions, ctx);
    const tarBytes = await dedupeInFlight(`${ctx.registryBase}|${cacheKey}`, async () => {
      const existing = await ctx.cache.get(cacheKey);
      if (existing) return existing;
      const entries = (await Promise.all(targets.map(async (target) => {
        const bytes = await fetchCachedTarball(target, ctx);
        return bytes ? { name: `${target.name}@${target.version}.tgz`, data: bytes } : null;
      }))).filter((entry): entry is { name: string; data: Uint8Array } => entry !== null);
      if (!entries.length) return null;
      const assembled = writeTar(entries);
      await ctx.cache.put(cacheKey, assembled, 'application/x-tar');
      return assembled;
    });
    if (!tarBytes) {
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'no framework packages found in registry' } });
    }
    return immutableResponse(tarBytes, 'application/x-tar');
  } catch (caught) {
    return jsonResponse(502, { error: { code: 'UPSTREAM', message: Errors.toError(caught).message } });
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
