// What the FACTORY GATE lays now that there is no router (ADR-0053): a request is a server action
// (its tile, by the path), the preview of a blueprint draft (`?previewToken`), or a page of the
// site — and a page of the site, whichever it is, goes to the SITE LINE of the project's root
// renderer, laid with the closure of everything the published site uses (the blueprint manifest,
// `roots.json`). Pure functions of data the gate holds itself (its store connectors, the factory
// tile descriptor, the manifest); no tile decides where a request goes.
import { actionGrantBinding, capabilityBinding, publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { CATALOG_MODULE, CATALOG_MODULE_ENV, ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import type { ILineInstruction, IArtifactRef } from '@mosetta/router/core';
import type { IModuleDescription } from '@mosetta/server-action/core';
import { EMPTY_ROOTS, parseRoots, referencesOfRoots, ROOTS_PATH, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import type { IRootsEntry, IBlueprintManifest } from '@mosetta/content/roots';
import { parsePublishedKey, PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { isIgnoredQuery } from '@mosetta/content/queryPolicy';
import { DOCUMENT_QUERY_PARAM } from '@mosetta/core';
import { artifactPath, closureHash, isCssEntityId, isRuntimeSubstitutedId, resolveClosure, ssrFullIdOf } from './router/closure';
import type { TDependencyGraph } from './router/closure';
import type { ITileDescriptor, TTileDescriptors } from './scriptEntries';
import { toolLeadOf } from './versionAlignment';
import { overriddenReference } from './previewOverride';
import type { TOverrides } from './previewOverride';

/** the live site of a project: every page, one isolate per engine and set */
export const SITE_PREFIX = 'site:';
/** the site as the editor previews it: drafts readable, never kept at the edge */
export const SITE_PREVIEW_PREFIX = 'site-preview:';
/** where server actions are called: `/api/server-action/<module full id>/<action>` */
export const ACTION_ROUTE_PREFIX = '/api/server-action/';

/**
 * The distributions a project has DISCONNECTED (ADR-0059), as the platform's Worker names them on
 * each request — comma-separated namespaces. Per request, not per runner: the runner is kept warm
 * per project, the setting changes under it. Anything else set it is dropped by the Worker.
 */
export const DISABLED_DISTRIBUTIONS_HEADER = 'x-mosetta-disabled-distributions';

/** the header's namespaces — well-formed, each once, in order; none when absent */
export function disabledDistributionsOf(headers: Headers): string[] {
  const raw = headers.get(DISABLED_DISTRIBUTIONS_HEADER);
  if (!raw) return [];
  return [...new Set(raw.split(',').map((n) => n.trim()).filter((n) => /^[a-z][a-z0-9-]{0,62}$/.test(n)))].sort();
}

/** a module of a disconnected distribution: authored under one of the namespaces */
const disconnected = (id: string, disabled: readonly string[]): boolean => {
  const namespace = /^_ns_(.+?)_t_/.exec(id)?.[1];
  return namespace !== undefined && disabled.includes(namespace);
};
/**
 * The caller as a PAGE's render is told of it: who, without what the person may do on the site
 * (`may` — @mosetta/server-action/access). A render may run actions (data fetched on the server) and
 * its page may be kept at the edge for everybody — an editor's allowances reaching it would let an
 * action for editors write drafts' data into a page any visitor then gets. Actions called by
 * address, and the site's addresses, keep them: their answers are nobody else's.
 */
export function pageCallerWord(word: string | null): string | null {
  if (!word) return word;
  try {
    const caller = JSON.parse(word) as Record<string, unknown> | null;
    if (!caller || typeof caller !== 'object' || Array.isArray(caller) || !('may' in caller)) return word;
    const { may: _may, ...who } = caller;
    return JSON.stringify(who);
  } catch {
    return null;
  }
}

/** the runner's own parameter in an edge key — never anyone's to send */
export const CACHE_KEY_PARAM = '__mosetta_rev';
/** the platform's own parameters: never taken off an address, whatever a project lists */
const RESERVED_QUERY = new Set(['previewToken', 'editorBridge', DOCUMENT_QUERY_PARAM]);

/**
 * A page's address as the site renders it and the edge keeps it: the parameters the project
 * ignores taken off (`queryPolicy` of @mosetta/content), the runner's own key parameter too, the
 * rest sorted by name — `?b=2&a=1` and `?a=1&b=2` are one page. The sort is stable: repeated
 * names keep their order (`?tag=x&tag=y` is not `?tag=y&tag=x`).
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
  /** the site's code sources in order — the host first — with their public bases (ADR-0070) */
  readonly sources?: readonly ITileHostBase[];
  /** a private entity's id → the source it is read from; absent from it — not the site's */
  readonly privateTileHostOf?: ReadonlyMap<string, string>;
  /** in a look with overrides (ADR-0076): the blocks led to their drafts' versions */
  readonly overrides?: TOverrides;
  /** what each server module offers (its tools, its handlers), as its build described it */
  readonly offers?: ReadonlyMap<string, IModuleDescription>;
}

/** a code source as an isolate is told of it: its key and where browsers load its code */
export interface ITileHostBase {
  readonly key: string;
  readonly publicBase: string;
  /** a draft laid over a palette for one look — never a source the site publishes against */
  readonly overlay?: true;
}

/** the store a site reads through: a key read, a listing */
export interface IBlueprintManifestSource {
  get(key: string): Promise<Response>;
  list(prefix: string): Promise<readonly { key: string }[]>;
}

/** a private module's ref, read from its source (the host's when it is the host's or unknown) */
const privateRef = (fullId: string, snap: IFactoryTileDescriptor | null): IArtifactRef => {
  const source = snap?.privateTileHostOf?.get(fullId);
  const host = snap?.sources?.[0]?.key;
  return { store: 'provider-private', path: `modules/${fullId}/${fullId}.js`, ...(source && source !== host ? { provider: source } : {}) };
};

/** the roots could not be READ (the store failed, not answered "none"): nothing to cache */
export class BlueprintManifestUnreadable extends Error {}

/** a store answer that is a failure, not an absence */
const failed = (res: Response): boolean => !res.ok && res.status !== 404;

/**
 * The project's roots: the file every publish keeps, or — a store that has none (a project from
 * before the file, a write that failed), or a file that names no page — derived from the live site
 * itself: the publish markers name every live page and its revision, the prefab metas their live
 * revisions. A store that FAILS (unreachable, a 5xx) throws BlueprintManifestUnreadable: an answer made of a
 * failure must not be kept as the site's truth.
 */
export async function blueprintManifestOf(source: IBlueprintManifestSource): Promise<IBlueprintManifest> {
  const read = async (key: string): Promise<Response> => {
    let res: Response;
    try {
      res = await source.get(key);
    } catch (e) {
      throw new BlueprintManifestUnreadable(`${key}: ${(e as Error).message ?? e}`);
    }
    if (failed(res)) {
      await res.body?.cancel();
      throw new BlueprintManifestUnreadable(`${key}: ${res.status}`);
    }
    return res;
  };
  const list = async (prefix: string) => {
    try {
      return await source.list(prefix);
    } catch (e) {
      throw new BlueprintManifestUnreadable(`list ${prefix}: ${(e as Error).message ?? e}`);
    }
  };
  const stored = await read(ROOTS_PATH);
  if (stored.ok) {
    const parsed = parseRoots(await stored.json());
    if (Object.keys(parsed.pages).length) return parsed;
  } else {
    await stored.body?.cancel();
  }
  let file = EMPTY_ROOTS;
  const live = (await list(PUBLISHED_PREFIX))
    .map((o) => parsePublishedKey(o.key.slice(PUBLISHED_PREFIX.length)))
    .filter((r): r is NonNullable<typeof r> => r !== null);
  for (const route of live) {
    const res = await read(`pages/${route.name}/versions/${route.rev}.json`);
    if (res.ok) file = withRootsEntry(file, 'pages', route.name, rootsEntryOf('pages', await res.json()));
    else await res.body?.cancel();
  }
  const metas = (await list('prefabs/')).map((o) => o.key).filter((key) => /^prefabs\/[^/]+\/prefab\.json$/.test(key));
  for (const key of metas) {
    const name = key.split('/')[1];
    const metaRes = await read(key);
    const meta = metaRes.ok ? await metaRes.json() as { live?: unknown } : null;
    if (!metaRes.ok) await metaRes.body?.cancel();
    if (typeof meta?.live !== 'number') continue;
    const res = await read(`prefabs/${name}/versions/${meta.live}.json`);
    if (res.ok) file = withRootsEntry(file, 'prefabs', name, rootsEntryOf('prefabs', await res.json()));
    else await res.body?.cancel();
  }
  return file;
}

/**
 * The roots file with its TOOLS at their latest (versionAlignment.ts): a page's root is the editor's
 * page block at whatever version it was created with, and the site renders it — and picks its
 * engine — at the latest the catalog has, like every other tool. Content references stay — but in
 * a look with overrides, the blocks overridden lead to their drafts.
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
 * The site's map for one ENGINE: the closure of what its pages (those whose root is of this
 * engine) and every published prefab name, by the catalog's graph — two engines' sites do not
 * carry each other's pages. Without what the ssr runtime provides itself (the react family),
 * without css, without an id the catalog does not hold (a roots file older than the code: the
 * page that names it learns what is missing by recomposition). Named by the set, its entities'
 * integrity included.
 */
export function siteLineSet(roots: IBlueprintManifest, snap: IFactoryTileDescriptor, engine: string, disabled: readonly string[] = []): { siblings: Record<string, IArtifactRef>; hash: string } {
  const own: IBlueprintManifest = {
    ...roots,
    pages: Object.fromEntries(Object.entries(roots.pages).filter(([, entry]) => ssrFullIdOf(entry.root) === engine)),
  };
  // a disconnected distribution's modules are not composed: its blocks leave the pages (the site
  // prunes them) and nothing asks for them
  const closure = resolveClosure(referencesOfRoots(own), snap.graph)
    .filter((id) => !isCssEntityId(id) && !isRuntimeSubstitutedId(id) && snap.catalog[id] !== undefined && !disconnected(id, disabled));
  const siblings: Record<string, IArtifactRef> = {};
  for (const id of closure) {
    const { integrity, provider } = snap.catalog[id] ?? {};
    siblings[`${id}.js`] = { store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) };
  }
  // named by what is disconnected too: a site composed before a distribution went off is another site
  return { siblings, hash: closureHash([...closure.map((id) => `${id}|${snap.catalog[id]?.integrity ?? ''}`), ...disabled.map((n) => `off:${n}`)]) };
}

/** the registry as an isolate may name it: web entries as they are, the rest by capability */
export function capabilityRefs(registry: readonly IStoreConnector[]): IStoreConnector[] {
  return registry.map((provider, index) => (provider.connector.transport === 'web'
    ? provider
    : { name: provider.name, store: provider.store, intent: provider.intent, connector: { transport: 'capability', binding: capabilityBinding(index) } }));
}

/** what the host grants server actions only, as an action may name it: by capability, found by its name */
export function actionGrantRefs(grants: readonly IStoreConnector[]): IStoreConnector[] {
  return grants.map((provider, index) => ({ name: provider.name, store: provider.store, intent: provider.intent, connector: { transport: 'capability', binding: actionGrantBinding(index) } }));
}

/**
 * A server action: its module by the path; a malformed path is answered at once. `grants` — what
 * the host grants actions only (stores they write on its behalf) — follow the registry.
 *
 * `snap` — the site's catalogs: a module runs only when a private catalog of one of the site's
 * code sources names it (ADR-0070), read from that source. A module merely lying in a store —
 * another project's, say — is no module of this site. Null — the catalogs could not be read: no
 * action runs on a guess.
 */
export function actionLineInstruction(pathname: string, registry: readonly IStoreConnector[], disabled: readonly string[] = [], grants: readonly IStoreConnector[] = [], snap: IFactoryTileDescriptor | null = null): ILineInstruction | Response {
  const [fullId, actionName] = pathname.slice(ACTION_ROUTE_PREFIX.length).split('/').filter(Boolean);
  if (!fullId || !actionName || !/^[A-Za-z0-9_.-]+$/.test(fullId)) {
    return new Response(JSON.stringify({ error: { code: 'BAD_SERVER_ACTION_ROUTE' } }), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  // a disconnected distribution's actions answer no more, like its blocks render no more
  if (disconnected(fullId, disabled)) {
    return new Response(JSON.stringify({ error: { code: 'DISTRIBUTION_DISCONNECTED' } }), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  if (!snap?.privateTileHostOf) {
    return new Response(JSON.stringify({ error: { code: 'CATALOG_UNREADABLE' } }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5' },
    });
  }
  if (!snap.privateTileHostOf.has(fullId)) {
    return new Response(JSON.stringify({ error: { code: 'ARTIFACT_NOT_FOUND', name: fullId } }), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  return {
    cacheId: `sa:${fullId}`,
    modules: { [ISOLATE_ENTRY_MODULE]: privateRef(fullId, snap) },
    // the registry by capability — the runner grants an action read-write where the store allows it;
    // beside it the site's tile hosts, the primary first (where the editor reads every tile from)
    data: {
      PROVIDER_ORIGIN: publicBaseOf(registry),
      PROVIDERS: [...capabilityRefs(registry), ...actionGrantRefs(grants)],
      // the sources the site publishes against: a draft laid over for a look is none of them
      ...(snap.sources?.length ? { TILE_HOSTS: snap.sources.filter((source) => !source.overlay).map(({ key, publicBase }) => ({ key, publicBase })) } : {}),
    },
  };
}

/** the site (or its preview) of one engine, composed with the site's set */
export function siteLineInstruction(opts: {
  engine: string;
  preview: boolean;
  set: { siblings: Record<string, IArtifactRef>; hash: string };
  registry: readonly IStoreConnector[];
  snap: IFactoryTileDescriptor;
  /** the distributions the project disconnected — the site prunes their blocks from its pages */
  disabled?: readonly string[];
  /**
   * a look with overrides (ADR-0076): the blocks led to their drafts, named by its rules — the tab's
   * look among them (`look`: what the page's actions are called with; a page draft's own the runner
   * reads again for them)
   */
  override?: { key: string; overrides: TOverrides; look?: string | null };
}): ILineInstruction {
  const { engine, preview, set, registry, snap, disabled = [], override } = opts;
  const content = capabilityRefs(registry).find((p) => p.store === 'content');
  return {
    cacheId: `${preview ? SITE_PREVIEW_PREFIX : SITE_PREFIX}${engine}:${set.hash}${override ? `+o:${override.key}` : ''}`,
    modules: { [ISOLATE_ENTRY_MODULE]: privateRef(engine, snap), ...set.siblings },
    // the catalog travels as a module, not in the env: the env is capped at 1 MiB, and the whole
    // platform's catalog in every site's env would take every site down together once it grows
    sources: { [CATALOG_MODULE]: `export default ${JSON.stringify(snap.entities)};` },
    data: {
      // every code source, the host first: an entity of another carries its key in the catalog
      PROVIDERS: snap.sources?.length ? snap.sources.map(({ key, publicBase }) => ({ key, publicBase })) : [{ publicBase: publicBaseOf(registry) }],
      [CATALOG_MODULE_ENV]: CATALOG_MODULE,
      ...(content ? { CONTENT_PROVIDER: content } : {}),
      SITE: true,
      ...(preview ? { PREVIEW: true } : {}),
      ...(disabled.length ? { DISABLED_NAMESPACES: [...disabled] } : {}),
      ...(override ? { OVERRIDES: override.overrides, ...(override.look ? { LOOK: override.look } : {}) } : {}),
    },
  };
}
