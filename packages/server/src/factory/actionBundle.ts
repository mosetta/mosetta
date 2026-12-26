import { ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import type { IArtifactRef } from '@mosetta/router/core';
import { parseTileId } from '@mosetta/runtime/naming';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { artifactPath } from '../router/closure';
import type { IFactoryTileDescriptor } from '../siteComposition';
import type { TWorkerModule } from '../types';
import type { ILocated } from './shared';

/** Internal per-invocation binding telling a bundled palette action worker which tile to invoke. */
export const ACTION_TARGET_BINDING = '__MOSETTA_ACTION_TARGET__';

/** Describes a palette@version ServerAction bundle and its trust tier for isolate pooling. */
export interface IActionBundle {
  /** Palette release identifier (`<pkg>@<ver>`). */
  readonly release: string;
  /** Canonical tile ID invoked by this request (`<pkg>@<ver>/<tile>/server`). */
  readonly targetId: string;
  /** True iff served from a trusted same-instance system catalog (`@mosetta/*`, non-overlay, non-external). */
  readonly trustedSystem: boolean;
  /** Deterministic sorted map of sibling server tiles in the same `(pkg@ver, hostKey)` release. */
  readonly tiles: Readonly<Record<string, IArtifactRef>>;
}

function sameWasmBytes(existing: TWorkerModule, incoming: ArrayBuffer): boolean {
  if (typeof existing === 'string') return false;
  const a = new Uint8Array(existing.wasm);
  const b = new Uint8Array(incoming);
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Merges a tile's co-located wasm assets into the shared bundle module map, returning a conflicting asset name if any. */
export function mergeBundleWasmAssets(
  target: Record<string, TWorkerModule>,
  incoming: Readonly<Record<string, TWorkerModule>>,
): string | null {
  for (const [assetName, assetMod] of Object.entries(incoming)) {
    const prev = target[assetName];
    if (prev !== undefined && (typeof assetMod === 'string' || !sameWasmBytes(prev, assetMod.wasm))) {
      return assetName;
    }
  }
  Object.assign(target, incoming);
  return null;
}

/** Builds the lazy ESM dispatcher (`module.js`) routing invocations to bundled palette server tiles. */
export function buildActionDispatcherSource(
  entries: readonly { readonly id: string; readonly moduleFile: string }[],
): string {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id));
  const loaderLines = sorted.map(({ id, moduleFile }) => (
    `  ${JSON.stringify(id)}: () => import(${JSON.stringify(`./${moduleFile}`)}),`
  ));
  return [
    `const TARGET_KEY = ${JSON.stringify(ACTION_TARGET_BINDING)};`,
    'const loaders = {',
    ...loaderLines,
    '};',
    'export default {',
    '  async fetch(request, env, ctx) {',
    '    const target = env && typeof env[TARGET_KEY] === "string" ? env[TARGET_KEY] : null;',
    '    const load = target && Object.prototype.hasOwnProperty.call(loaders, target) ? loaders[target] : null;',
    '    if (!load) {',
    '      return new Response(',
    '        JSON.stringify({ error: { code: "ACTION_TARGET_NOT_FOUND", target } }),',
    '        { status: 404, headers: { "content-type": "application/json; charset=utf-8" } },',
    '      );',
    '    }',
    '    const loaded = await load();',
    '    const mod = loaded && loaded.default ? loaded.default : loaded;',
    '    const forwardedEnv = { ...env };',
    '    delete forwardedEnv[TARGET_KEY];',
    '    return mod.fetch(request, forwardedEnv, ctx);',
    '  },',
    '};',
    '',
  ].join('\n');
}

/** Finalizes the flat module map (`module.js` dispatcher + `sa_N.js` tiles) for admitted action tiles. */
export function finalizeActionBundleModules(
  modules: Record<string, TWorkerModule>,
  admitted: readonly { readonly id: string; readonly code: string }[],
): { readonly admittedTargets: ReadonlySet<string>; readonly isBundled: boolean } {
  const sorted = [...admitted].sort((a, b) => a.id.localeCompare(b.id));
  const isBundled = sorted.length > 1;
  if (isBundled) {
    const dispatchEntries = sorted.map((entry, index) => {
      const moduleFile = `sa_${index}.js`;
      modules[moduleFile] = entry.code;
      return { id: entry.id, moduleFile };
    });
    modules[ISOLATE_ENTRY_MODULE] = buildActionDispatcherSource(dispatchEntries);
  } else {
    modules[ISOLATE_ENTRY_MODULE] = sorted[0].code;
  }
  return { admittedTargets: new Set(sorted.map((entry) => entry.id)), isBundled };
}

function tileRefOf(fullId: string, snap: IFactoryTileDescriptor, hostKey: string): IArtifactRef {
  const primary = snap.sources?.[0]?.key;
  const integrity = snap.privateCatalog?.[fullId]?.integrity;
  return {
    store: 'provider-private',
    path: artifactPath(fullId),
    ...(integrity ? { integrity } : {}),
    ...(hostKey && hostKey !== primary ? { provider: hostKey } : {}),
  };
}

const SUBDOMAIN_SOURCE_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

const TRUSTED_SYSTEM_HOSTS = new WeakMap<IFactoryTileDescriptor, ReadonlyMap<string, ReadonlySet<string> | null>>();

function sameHttpOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    // safe: malformed publicBase URL is treated as untrusted
    return false;
  }
}

function connectorOriginOf(entry: IStoreConnector | undefined): string | null {
  if (entry?.connector.transport !== 'web') return null;
  try {
    return new URL(entry.connector.url).origin;
  } catch {
    // safe: malformed connector URL is treated as untrusted
    return null;
  }
}

function sameStorageBackend(a: IStoreConnector | undefined, b: IStoreConnector | undefined): boolean {
  if (!a || !b) return false;
  if (a.connector.transport === 's3' && b.connector.transport === 's3') {
    return a.connector.endpoint === b.connector.endpoint && a.connector.bucket === b.connector.bucket;
  }
  const originA = connectorOriginOf(a);
  return originA !== null && originA === connectorOriginOf(b);
}

function allowedPrivatePalettesFor(registry: readonly IStoreConnector[], source: string): ReadonlySet<string> | null {
  const matched = registry.filter((entry) => (entry.source ?? PRIMARY_TILE_HOST) === source && entry.store === 'private-code');
  if (matched.length === 0 || matched.some((entry) => !Array.isArray(entry.palettes))) return null;
  return new Set(matched.flatMap((entry) => entry.palettes!));
}

function isSameInstanceSource(registry: readonly IStoreConnector[], key: string): boolean {
  const primaryPublic = registry.find((entry) => (entry.source ?? PRIMARY_TILE_HOST) === PRIMARY_TILE_HOST && entry.store === 'public-code');
  const primaryPrivate = registry.find((entry) => (entry.source ?? PRIMARY_TILE_HOST) === PRIMARY_TILE_HOST && entry.store === 'private-code');
  const sourcePublic = registry.find((entry) => entry.source === key && entry.store === 'public-code');
  const sourcePrivate = registry.find((entry) => entry.source === key && entry.store === 'private-code');
  if (!sourcePrivate) return false;
  const publicAligned = !sourcePublic || sameStorageBackend(primaryPublic, sourcePublic);
  const privateAligned = sameStorageBackend(primaryPrivate, sourcePrivate)
    || (sourcePrivate.connector.transport === 'web' && sameStorageBackend(primaryPublic, sourcePrivate));
  return publicAligned && privateAligned;
}

/** Registers host-verified trusted same-instance system sources for a merged catalog snapshot. */
export function registerTrustedSystemHostsFromRegistry(
  snap: IFactoryTileDescriptor,
  options: {
    readonly registry: readonly IStoreConnector[];
    readonly sources: readonly string[];
    readonly draftOf: ReadonlyMap<string, unknown>;
  },
): void {
  const { registry, sources, draftOf } = options;
  const trusted = new Map<string, ReadonlySet<string> | null>();
  if (sources[0] !== PRIMARY_TILE_HOST) {
    TRUSTED_SYSTEM_HOSTS.set(snap, trusted);
    return;
  }
  if (!draftOf.has(PRIMARY_TILE_HOST)) {
    trusted.set(PRIMARY_TILE_HOST, allowedPrivatePalettesFor(registry, PRIMARY_TILE_HOST));
  }
  for (const key of sources) {
    if (key === PRIMARY_TILE_HOST || draftOf.has(key) || !SUBDOMAIN_SOURCE_RE.test(key)) continue;
    const allowed = allowedPrivatePalettesFor(registry, key);
    if (allowed?.size && isSameInstanceSource(registry, key)) trusted.set(key, allowed);
  }
  TRUSTED_SYSTEM_HOSTS.set(snap, trusted);
}

function isFallbackTrustedHost(pkg: string, hostKey: string, snap: IFactoryTileDescriptor): boolean {
  if (hostKey === PRIMARY_TILE_HOST) return true;
  if (!SUBDOMAIN_SOURCE_RE.test(hostKey)) return false;
  const hostSource = snap.sources?.find((source) => source.key === hostKey && !source.overlay);
  return Boolean(hostSource?.palettes?.includes(pkg) && sameHttpOrigin(snap.sources?.[0]?.publicBase, hostSource.publicBase));
}

function isTrustedSystemHost(pkg: string, hostKey: string, snap: IFactoryTileDescriptor): boolean {
  if (!pkg.startsWith('@mosetta/')) return false;
  if ((snap.sources?.[0]?.key ?? PRIMARY_TILE_HOST) !== PRIMARY_TILE_HOST) return false;
  if (snap.sources?.some((source) => source.key === hostKey && source.overlay === true)) return false;
  const registered = TRUSTED_SYSTEM_HOSTS.get(snap);
  if (registered) {
    const allowed = registered.get(hostKey);
    return allowed !== undefined && (allowed === null || allowed.has(pkg));
  }
  return isFallbackTrustedHost(pkg, hostKey, snap);
}

function siblingServerIdsOf(
  privateTileHostOf: ReadonlyMap<string, string>,
  target: { readonly pkg: string; readonly version: string; readonly hostKey: string; readonly fullId: string },
): string[] {
  const siblingIds: string[] = [];
  for (const [id, source] of privateTileHostOf) {
    if (source !== target.hostKey) continue;
    const other = parseTileId(id);
    if (other && other.facet === 'server' && other.pkg === target.pkg && other.version === target.version) {
      siblingIds.push(id);
    }
  }
  if (!siblingIds.includes(target.fullId)) siblingIds.push(target.fullId);
  return siblingIds.sort();
}

/**
 * Resolves the sibling server-tile bundle and system-trust classification for a routed action tile.
 * Returns `null` when `fullId` is not a versioned server tile present in `snap.privateTileHostOf`.
 */
export function actionBundleFor(fullId: string, snap: IFactoryTileDescriptor | null): IActionBundle | null {
  const parsed = parseTileId(fullId);
  if (!parsed || parsed.facet !== 'server' || parsed.version === 'live') return null;
  const privateHosts = snap?.privateTileHostOf;
  const hostKey = privateHosts?.get(fullId);
  if (!hostKey || !privateHosts || !snap) return null;

  const siblingIds = siblingServerIdsOf(privateHosts, { pkg: parsed.pkg, version: parsed.version, hostKey, fullId });
  const tiles: Record<string, IArtifactRef> = {};
  for (const id of siblingIds) tiles[id] = tileRefOf(id, snap, hostKey);
  return {
    release: `${parsed.pkg}@${parsed.version}`,
    targetId: fullId,
    trustedSystem: isTrustedSystemHost(parsed.pkg, hostKey, snap),
    tiles,
  };
}

/** Computes a deterministic source identity across all refs in an action bundle for in-RAM composition caching. */
export async function actionBundleSourceIdentity(
  bundle: IActionBundle,
  resolver: { locate(ref: IArtifactRef): ILocated | null },
): Promise<string> {
  const refs = Object.entries(bundle.tiles)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, ref]) => [
      id,
      ref.store,
      ref.provider ?? null,
      ref.path,
      ref.integrity ?? null,
      resolver.locate(ref)?.url ?? null,
    ]);
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(refs))),
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
