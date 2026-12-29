import type { ISiteManifestRoute } from '@mosetta/content/manifest';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { parseTileId } from '@mosetta/runtime/naming';
import type { IDescribedAction, IServerActionCacheConfig, TActionCapability } from '@mosetta/server-action/core';
import type { IFactoryTileDescriptor } from '../siteComposition';
import type { IRuntimeContextTarget } from '../types';

export interface IActionLineMeta {
  readonly actionName: string | null;
  readonly actionDescribed?: boolean;
  readonly actionCapabilities?: readonly TActionCapability[];
  readonly actionOptionalCapabilities?: readonly TActionCapability[];
  readonly actionCache?: IServerActionCacheConfig | null;
  readonly actionRemote?: boolean;
}

/** Looks up a described ServerAction in the module's build offers catalog. */
export function describedActionOf(
  snap: IFactoryTileDescriptor | null,
  fullId: string,
  actionName: string,
): IDescribedAction | null {
  if (!snap?.offers || !fullId || !actionName) return null;
  return snap.offers.get(fullId)?.actions.find((action) => action.name === actionName) ?? null;
}

/** Reports whether an action needs block settings hydrated before dispatch. */
export function actionNeedsBlockSettings(described: IDescribedAction | null): boolean {
  // Safe legacy fallback: pre-capability manifests omit `capabilities` on described actions.
  if (!described || described.capabilities === undefined) return true;
  return described.capabilities.includes('block.settings')
    || Boolean(described.optionalCapabilities?.includes('block.settings'));
}

/** Extracts normalized action metadata fields from a described ServerAction. */
export function actionMetaOf(actionName: string, described: IDescribedAction | null): IActionLineMeta {
  return {
    actionName: actionName || null,
    ...(described ? { actionDescribed: true } : {}),
    ...(described?.capabilities !== undefined ? { actionCapabilities: described.capabilities } : {}),
    ...(described?.optionalCapabilities?.length ? { actionOptionalCapabilities: described.optionalCapabilities } : {}),
    ...(described?.cache ? { actionCache: described.cache } : {}),
    ...(described?.remote !== undefined ? { actionRemote: described.remote } : {}),
  };
}

function describedHandlerOf(
  snap: IFactoryTileDescriptor | null,
  fullId: string,
  handlerName: string,
): { readonly name: string } | null {
  if (!snap?.offers || !fullId || !handlerName) return null;
  return snap.offers.get(fullId)?.handlers.find((handler) => handler.name === handlerName) ?? null;
}

/** Resolves a stable, version-free ServerAction or endpoint handler target only when confirmed in offers. */
export function actionRuntimeTargetOf(options: {
  readonly fullId: string;
  readonly kind: 'action' | 'handler';
  readonly name: string;
  readonly snap: IFactoryTileDescriptor | null;
  readonly hasOverride: boolean;
  readonly described?: IDescribedAction | null;
}): { readonly runtimeTarget?: IRuntimeContextTarget } {
  if (options.hasOverride) return {};
  const confirmed = options.kind === 'action'
    ? (options.described !== undefined ? options.described : describedActionOf(options.snap, options.fullId, options.name))
    : describedHandlerOf(options.snap, options.fullId, options.name);
  if (!confirmed) return {};
  const parsed = parseTileId(options.fullId);
  if (!parsed || parsed.facet !== 'server' || parsed.version === 'live') return {};
  return { runtimeTarget: { kind: 'action', id: `${parsed.pkg}/${parsed.tile}/${confirmed.name}` } };
}

/** Resolves a stable, version-free SSR page target only for confirmed published non-endpoint routes. */
export function ssrRuntimeTargetOf(options: {
  readonly route: ISiteManifestRoute | null;
  readonly preview: boolean;
  readonly hasOverride: boolean;
  readonly roots: IBlueprintManifest;
}): { readonly runtimeTarget?: IRuntimeContextTarget } {
  const { route, preview, hasOverride, roots } = options;
  if (preview || hasOverride || !route || route.endpoint) return {};
  if (!Object.prototype.hasOwnProperty.call(roots.pages, route.name)) return {};
  return { runtimeTarget: { kind: 'ssr', id: route.name } };
}
