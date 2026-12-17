// What the FACTORY GATE lays now that there is no router: a request is a server action
// (its tile, by the path), the preview of a blueprint draft (`?previewToken`), or a page of the
// site — and a page of the site, whichever it is, goes to the SITE LINE of the project's root
// renderer, laid with the closure of everything the published site uses (the blueprint manifest,
// `roots.json`). Pure functions of data the gate holds itself; no tile decides where a request goes.
import { actionGrantBinding, capabilityBinding, publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { CATALOG_MODULE, CATALOG_MODULE_ENV, ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import type { ILineInstruction, IArtifactRef } from '@mosetta/router/core';
import type { IModuleDescription } from '@mosetta/server-action/core';
import { EMPTY_ROOTS, referencesOfRoots } from '@mosetta/content/roots';
import type { IRootsEntry, IBlueprintManifest } from '@mosetta/content/roots';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import { isIgnoredQuery } from '@mosetta/content/queryPolicy';
import { DOCUMENT_QUERY_PARAM, Errors } from '@mosetta/core/internal';
import type { IDisabledExtension } from '@mosetta/core/internal';
import { formatTileId, isValidPackageName, parseBlueprintRef } from '@mosetta/runtime/naming';
import { BlueprintManifestUnreadable } from './errors';
import { jsonErrorResponse } from './internal/httpHelpers';
import { ACTION_ROUTE_PREFIX, artifactPath, closureHash, isCssEntityId, isRuntimeSubstitutedId, parseServerActionRoute, resolveClosure, ssrFullIdOf } from './router/closure';
import type { TDependencyGraph } from './router/closure';
import type { ITileDescriptor, TTileDescriptors } from './scriptEntries';
import { slotExtensionRefsForCatalog } from './ssr/extensions';
import { toolLeadOf } from './versionAlignment';
import { overriddenReference } from './previewOverride';
import type { TOverrides } from './previewOverride';

export { ACTION_ROUTE_PREFIX, BlueprintManifestUnreadable, parseServerActionRoute };
export { RETIRED_VERSIONS_HEADER, retiredVersionsOf } from './factory/actionVersionGate';

/** the live site of a project: every page, one isolate per engine and set */
export const SITE_PREFIX = 'site:';
/** the site as the editor previews it: drafts readable, never kept at the edge */
export const SITE_PREVIEW_PREFIX = 'site-preview:';

/**
 * The distributions a project has DISCONNECTED, as the platform's Worker names them on
 * each request — comma-separated package names. Per request, not per runner.
 */
export const DISABLED_DISTRIBUTIONS_HEADER = 'x-mosetta-disabled-distributions';

/** the header's package names — well-formed, each once, in order; none when absent */
export function disabledDistributionsOf(headers: Headers): string[] {
  const raw = headers.get(DISABLED_DISTRIBUTIONS_HEADER);
  if (!raw) return [];
  return [...new Set(raw.split(',').map((n) => n.trim()).filter(isValidPackageName))].sort();
}

/** a module of a disconnected distribution: authored under one of the packages */
function disconnected(id: string, disabled: readonly string[]): boolean {
  const parsed = parseBlueprintRef(id);
  return parsed !== null && disabled.includes(parsed.pkg);
}

/**
 * Public page renders are anonymous: their actions and HTML may enter a shared edge cache.
 * Actions called directly and the site's API addresses keep their authenticated caller.
 */
export function pageCallerWord(_word: string | null): null {
  return null;
}

/** the runner's own parameter in an edge key — never anyone's to send */
export const CACHE_KEY_PARAM = '__mosetta_rev';
/** the platform's own parameters: never taken off an address, whatever a project lists */
const RESERVED_QUERY = new Set(['previewToken', 'editorBridge', DOCUMENT_QUERY_PARAM]);

/**
 * A page's address as the site renders it and the edge keeps it: ignored query parameters and
 * the runner's own key parameter stripped, remaining parameters sorted stably by name.
 */
export function normalizedSiteUrl(url: URL, ignored: readonly string[]): URL {
  const params = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (name === CACHE_KEY_PARAM) continue;
    if (!RESERVED_QUERY.has(name) && isIgnoredQuery(name, ignored)) continue;
    params.append(name, value);
  }
  params.sort();
  const out = new URL(url);
  out.search = params.toString();
  return out;
}

export interface IFactoryTileDescriptor {
  readonly entities: readonly ITileDescriptor[];
  readonly catalog: TTileDescriptors;
  readonly graph: TDependencyGraph;
  /** the site's code sources in order — the host first — with their public bases */
  readonly sources?: readonly ITileHostBase[];
  /** a private entity's id → the source it is read from; absent from it — not the site's */
  readonly privateTileHostOf?: ReadonlyMap<string, string>;
  /** Per-source `pkg -> latest` map read from each non-draft private `index.json`. */
  readonly privateLatestOf?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The same trusted private catalogue used to choose the actual routed monolith. */
  readonly privateCatalog?: TTileDescriptors;
  /** in a look with overrides: the blocks led to their drafts' versions */
  readonly overrides?: TOverrides;
  /** what each server module offers (its tools, its handlers), as its build described it */
  readonly offers?: ReadonlyMap<string, IModuleDescription>;
}

/** a code source as an isolate is told of it: its key, public base, and optional palette filter */
export interface ITileHostBase {
  readonly key: string;
  readonly publicBase: string;
  readonly palettes?: readonly string[];
  /** a draft laid over a palette for one look — never a source the site publishes against */
  readonly overlay?: true;
}

/** the store a site reads through: a key read */
export interface IBlueprintManifestSource {
  get(key: string): Promise<Response>;
  list?(prefix: string): Promise<readonly { key: string }[]>;
}

/** a private module's ref, read from its source (the host's when it is the host's or unknown) */
function privateRef(fullId: string, snap: IFactoryTileDescriptor | null): IArtifactRef {
  const source = snap?.privateTileHostOf?.get(fullId);
  const host = snap?.sources?.[0]?.key;
  const integrity = snap?.privateCatalog?.[fullId]?.integrity;
  return {
    store: 'provider-private',
    path: artifactPath(fullId),
    ...(integrity ? { integrity } : {}),
    ...(source && source !== host ? { provider: source } : {}),
  };
}

/**
 * The project's roots from the atomic site manifest (`manifest.json`). A missing manifest (`404`)
 * means nothing is published yet (`EMPTY_ROOTS`); a store failure throws `BlueprintManifestUnreadable`.
 */
export async function blueprintManifestOf(source: IBlueprintManifestSource): Promise<IBlueprintManifest> {
  let res: Response;
  try {
    res = await source.get(MANIFEST_PATH);
  } catch (caught) {
    const error = Errors.toError(caught);
    throw new BlueprintManifestUnreadable(`${MANIFEST_PATH}: ${error.message}`, error);
  }
  if (!res.ok && res.status !== 404) {
    await res.body?.cancel();
    throw new BlueprintManifestUnreadable(`${MANIFEST_PATH}: ${res.status}`);
  }
  if (res.status === 404) {
    await res.body?.cancel();
    return EMPTY_ROOTS;
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch (caught) {
    const error = Errors.toError(caught);
    throw new BlueprintManifestUnreadable(`${MANIFEST_PATH}: ${error.message}`, error);
  }
  const manifest = parseSiteManifest(raw);
  if (!manifest) throw new BlueprintManifestUnreadable(`${MANIFEST_PATH}: malformed manifest`);
  return manifest.roots;
}

/**
 * The roots file with its TOOLS at their latest (versionAlignment.ts); in a look with overrides,
 * overridden blocks lead to their drafts.
 */
export function manifestAtLatestTools(roots: IBlueprintManifest, catalog: TTileDescriptors, overrides?: TOverrides): IBlueprintManifest {
  const tools = toolLeadOf(catalog);
  const lead = overrides ? (reference: unknown) => (typeof reference === 'string' ? overriddenReference(tools(reference) as string, overrides) : tools(reference)) : tools;
  const entries = (of: Readonly<Record<string, IRootsEntry>>) => Object.fromEntries(Object.entries(of).map(([name, entry]) => [name, {
    ...entry,
    ...(entry.root ? { root: lead(entry.root) as string } : {}),
    refs: entry.refs.map((ref) => lead(ref) as string),
  }]));
  return { ...roots, pages: entries(roots.pages), prefabs: entries(roots.prefabs) };
}

/** the engine of the site: the ssr facet of the root most of the published pages use */
export function defaultRootRendererOf(roots: IBlueprintManifest): string | null {
  const counts = new Map<string, number>();
  for (const entry of Object.values(roots.pages)) {
    const engine = ssrFullIdOf(entry.root);
    if (engine) counts.set(engine, (counts.get(engine) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [engine, n] of counts) {
    if (best === null || n > counts.get(best)! || (n === counts.get(best)! && engine < best)) best = engine;
  }
  return best;
}

/**
 * The site's map for one ENGINE: the closure of what its pages and every published prefab name,
 * excluding css, runtime-substituted packages, disconnected distributions, and absent catalog ids.
 */
export function siteLineSet(
  ...args: [roots: IBlueprintManifest, snap: IFactoryTileDescriptor, engine: string, disabled?: readonly string[], disabledExtensions?: readonly IDisabledExtension[]]
): { siblings: Record<string, IArtifactRef>; hash: string } {
  const [roots, snap, engine, disabled = [], disabledExtensions = []] = args;
  const own: IBlueprintManifest = { ...roots, pages: Object.fromEntries(Object.entries(roots.pages).filter(([, entry]) => ssrFullIdOf(entry.root) === engine)) };
  const rootRefs = referencesOfRoots(own).map((ref) => {
    const p = parseBlueprintRef(ref);
    return p ? formatTileId(p) : ref;
  });
  const extRefs = slotExtensionRefsForCatalog({ rootRefs, catalog: snap.catalog, disabledDistributions: disabled, disabledExtensions });
  const closure = resolveClosure([...rootRefs, ...extRefs], snap.graph)
    .filter((id) => !isCssEntityId(id) && !isRuntimeSubstitutedId(id) && snap.catalog[id] !== undefined && !disconnected(id, disabled));
  const siblings: Record<string, IArtifactRef> = {};
  for (const id of closure) {
    const { integrity, provider } = snap.catalog[id] ?? {};
    siblings[`${id}.js`] = { store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) };
  }
  const disabledExtKeys = disabledExtensions.map((d) => `ext-off:${d.source ?? ''}|${d.palette}|${d.kind}|${d.name}`);
  return { siblings, hash: closureHash([...closure.map((id) => `${id}|${snap.catalog[id]?.integrity ?? ''}`), ...disabled.map((n) => `off:${n}`), ...disabledExtKeys]) };
}

/** the registry as an isolate may name it: managed content and code by capability, including web connectors */
export function capabilityRefs(registry: readonly IStoreConnector[]): IStoreConnector[] {
  return registry.map((provider, index) => (provider.connector.transport === 'web' && !['content', 'public-code', 'private-code'].includes(provider.store)
    ? provider
    : { name: provider.name, store: provider.store, intent: provider.intent, ...(provider.source ? { source: provider.source } : {}), connector: { transport: 'capability', binding: capabilityBinding(index) } }));
}

/** what the host grants server actions only, as an action may name it: by capability, found by its name */
export function actionGrantRefs(grants: readonly IStoreConnector[]): IStoreConnector[] {
  return grants.map((provider, index) => ({ name: provider.name, store: provider.store, intent: provider.intent, connector: { transport: 'capability', binding: actionGrantBinding(index) } }));
}

/**
 * A server action: its module by the path; a malformed path is answered at once.
 * Runs only when a private catalog of one of the site's code sources names the module.
 */
export function actionLineInstruction(
  ...args: [pathname: string, registry: readonly IStoreConnector[], disabled?: readonly string[], grants?: readonly IStoreConnector[], snap?: IFactoryTileDescriptor | null]
): ILineInstruction | Response {
  const [pathname, registry, disabled = [], grants = [], snap = null] = args;
  const parsed = parseServerActionRoute(pathname);
  if (!parsed) return jsonErrorResponse(400, { code: 'BAD_SERVER_ACTION_ROUTE' });
  const { fullId } = parsed;
  if (disconnected(fullId, disabled)) {
    return jsonErrorResponse(404, { code: 'DISTRIBUTION_DISCONNECTED' });
  }
  if (!snap?.privateTileHostOf) {
    return jsonErrorResponse(503, { code: 'CATALOG_UNREADABLE' }, { 'retry-after': '5' });
  }
  if (!snap.privateTileHostOf.has(fullId)) {
    return jsonErrorResponse(404, { code: 'ARTIFACT_NOT_FOUND', name: fullId });
  }
  return {
    cacheId: `sa:${fullId}`,
    modules: { [ISOLATE_ENTRY_MODULE]: privateRef(fullId, snap) },
    data: {
      PROVIDER_ORIGIN: publicBaseOf(registry),
      PROVIDERS: [...capabilityRefs(registry), ...actionGrantRefs(grants)],
      ...(snap.sources?.length ? {
        TILE_HOSTS: snap.sources.filter((source) => !source.overlay).map(({ key, publicBase, palettes }) => ({
          key,
          publicBase,
          ...(palettes?.length ? { palettes } : {}),
        })),
      } : {}),
    },
  };
}

/** Options for constructing a site line instruction. */
export interface ISiteLineInstructionOptions {
  readonly engine: string;
  readonly preview: boolean;
  readonly set: { readonly siblings: Record<string, IArtifactRef>; readonly hash: string };
  readonly registry: readonly IStoreConnector[];
  readonly snap: IFactoryTileDescriptor;
  readonly disabled?: readonly string[];
  readonly disabledExtensions?: readonly IDisabledExtension[];
  readonly override?: { readonly key: string; readonly overrides: TOverrides; readonly look?: string | null };
}

/** the site (or its preview) of one engine, composed with the site's set */
export function siteLineInstruction(opts: ISiteLineInstructionOptions): ILineInstruction {
  const { engine, preview, set, registry, snap, disabled = [], disabledExtensions = [], override } = opts;
  const content = capabilityRefs(registry).find((p) => p.store === 'content');
  return {
    cacheId: `${preview ? SITE_PREVIEW_PREFIX : SITE_PREFIX}${engine}:${set.hash}${override ? `+o:${override.key}` : ''}`,
    modules: { [ISOLATE_ENTRY_MODULE]: privateRef(engine, snap), ...set.siblings },
    sources: { [CATALOG_MODULE]: `export default ${JSON.stringify(snap.entities)};` },
    data: {
      PROVIDERS: snap.sources?.length ? snap.sources.map(({ key, publicBase }) => ({ key, publicBase })) : [{ publicBase: publicBaseOf(registry) }],
      [CATALOG_MODULE_ENV]: CATALOG_MODULE,
      ...(content ? { CONTENT_PROVIDER: content } : {}),
      SITE: true,
      ...(preview ? { PREVIEW: true } : {}),
      ...(disabled.length ? { DISABLED_NAMESPACES: [...disabled] } : {}),
      ...(disabledExtensions.length ? { DISABLED_EXTENSIONS: [...disabledExtensions] } : {}),
      ...(override ? { OVERRIDES: override.overrides, ...(override.look ? { LOOK: override.look } : {}) } : {}),
    },
  };
}
