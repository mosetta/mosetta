import { ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import type { IArtifactRef } from '@mosetta/router/core';
import { parseTileId } from '@mosetta/runtime/naming';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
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
  /** True iff served from the trusted primary system catalog (`@mosetta/*` on `PRIMARY_TILE_HOST`, non-overlay). */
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

function isTrustedSystemHost(pkg: string, hostKey: string, snap: IFactoryTileDescriptor): boolean {
  if (!pkg.startsWith('@mosetta/') || hostKey !== PRIMARY_TILE_HOST) return false;
  const primaryKey = snap.sources?.[0]?.key ?? PRIMARY_TILE_HOST;
  const isOverlay = Boolean(snap.sources?.some((source) => source.key === hostKey && source.overlay === true));
  return !isOverlay && primaryKey === PRIMARY_TILE_HOST;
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
