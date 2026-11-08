// THE FACTORY GATE (ADR-0053, ADR-0071): decides where a request goes — an action line, a preview
// line or the site line — looks in the mosaic cache, merges the tile host descriptors of the site
// into one factory tile descriptor, and lays the lines from the tiles they need. It never decides
// which page an address names: the site line does. (Wire names stay: `PROVIDERS`, `modules.json`,
// the `site:`/`sa:` line names, the Server-Timing labels.)
import {
  COMPOSED_ENV,
  CONTENT_GENERATION_HEADER,
  DEGRADED_HEADER,
  ISOLATE_ENTRY_MODULE,
  RECOMPOSE_HEADER,
  RECOMPOSE_MANIFEST_ENTRY,
  RECOMPOSE_REFS_HEADER,
  RECOMPOSED_HEADER,
  SITE_ENGINE_ENV,
  SITE_ENGINE_HEADER,
  storesFromSingleOrigin,
  UNIVERSAL_GLUE_SOURCE,
} from '@mosetta/router/core';
import { artifactPath, closureHash, ssrFullIdOf } from './router/closure';
import { ACTION_ROUTE_PREFIX, actionLineInstruction, CACHE_KEY_PARAM, pageCallerWord, defaultRootRendererOf, disabledDistributionsOf, normalizedSiteUrl, manifestAtLatestTools, blueprintManifestOf, BlueprintManifestUnreadable, SITE_PREFIX, SITE_PREVIEW_PREFIX, siteLineInstruction, siteLineSet } from './siteComposition';
import { toolLeadOf } from './versionAlignment';
import type { IFactoryTileDescriptor } from './siteComposition';
import { mergeTileHosts } from './tileHosts';

// the header a host names a project's disconnected distributions in (ADR-0059) — read per request
export { DISABLED_DISTRIBUTIONS_HEADER } from './siteComposition';
import { tileDescriptorsOf, graphOf } from './scriptEntries';
import type { ITileDescriptor, TTileDescriptors } from './scriptEntries';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { versionedUrl } from '@mosetta/runtime/resolver';
import { ignoredQueryOf } from '@mosetta/content/queryPolicy';
import { parsePreviewToken, previewDocPath } from './previewToken';
import { parseTar } from '@mosetta/tar';
import { BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DESCRIBE_HEADER, DRAFT_ACCESS_HEADER, encodeBlock, encodeEndpoint, ENDPOINT_HEADER, IDENTITY_HEADER, serverActionRoute, SESSION_COOKIE } from '@mosetta/server-action/core';
import type { IBlock, IModuleDescription } from '@mosetta/server-action/core';
import { endpointCallOf, ledEndpoint, matchEndpoint, serveMcpEndpoint, serverToolLeadOf } from './siteEndpoints';
import { BlockReader } from './blockReader';
import { draftConnectorsOf, draftSourceOf, overlayOf, overridesOf, parsePreviewOverride, PREVIEW_OVERRIDE_HEADER } from './previewOverride';
import type { IPreviewOverride } from './previewOverride';
import {
  actionGrantIndexOf,
  tileHostsOf,
  effectiveMode,
  PRIMARY_TILE_HOST,
  parseStoreConnectors,
  StoreConnectors,
  connectorsFromSingleOrigin,
  publicBaseOf,
  registryIndexOf,
  StoreCapabilityCore,
} from '@mosetta/stores';
import type { IStoreConnector, StoreIntent, TCapabilityGrant } from '@mosetta/stores';
import type { ILineInstruction, IArtifactRef, IRouterStores } from '@mosetta/router/core';
import type { IRenderEnv, IResponseCache, IWorkerLoader, TWorkerModule } from './types';
import { ServerTiming, withServerTiming } from './serverTiming';
import { withBoundedBrowserCaching } from './browserCaching';
import { CONFIG_PATH, GENERATION_PATH } from '@mosetta/content/paths';
import { SITE_ICON_HEADER } from './seo';

/** a short word for an icon's address — what a cache key carries of it */
const iconTagOf = (icon: string): string => {
  let hash = 5381;
  for (let i = 0; i < icon.length; i++) hash = ((hash * 33) ^ icon.charCodeAt(i)) >>> 0;
  return hash.toString(36);
};

// THE THIN RUNNER: a dumb fetch-compose-run shell with a FROZEN list of duties —
// socket (ping), mapping the request to the app's stores, fetching+caching artifacts,
// composing isolates with the embedded UNIVERSAL GLUE, and answering "can't serve". There is no
// router (ADR-0053): the runner tells a server action, a preview and the live site apart by the
// request alone (`siteComposition.ts`); matching an address to a page is NOT its knowledge — the
// site isolate does it, and only tells the runner which engine renders an address it does not.

const COMPAT_DATE = '2024-11-01';
// isolates are composed with nodejs_compat: the build monolith (@mosetta/build inside an
// isolate) uses node:path/node:crypto deliberately NOT behind a port — workerd provides them.
// workerd's node:fs (a virtual /bundle, nothing from the host) hides behind a separate flag —
// the CJS ecosystem (graceful-fs etc.) imports it at the top level
const COMPAT_FLAGS = ['nodejs_compat', 'enable_nodejs_fs_module'];
const PROVIDER_HEADER = 'x-mosetta-provider';
// sized for SSR closures (a site's instruction names dozens of siblings; entries are shared across
// pages through the same URLs) — still a bound, not a duty change
const ARTIFACT_LRU = 256;
// recomposition: cap on the total size of reported modules — untrusted input must not
// inflate the composition without bound
const RECOMPOSE_MAX_BYTES = 32 * 1024 * 1024;
// a recomposition by reference is a short list of ids
const RECOMPOSE_REFS_MAX_BYTES = 64 * 1024;
// how long a request waits for another's composition of the same isolate before composing itself
const COMPOSE_WAIT_MS = 15_000;

/**
 * An isolate's answer TO THE RUNNER, read no further than `max` bytes: the size is checked while
 * reading, not after — module code must not make the platform's shared Worker buffer without bound.
 */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    throw new Error(`answer of ${declared} bytes > ${max}`);
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`answer over ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
// Only a LIVE page render is cacheable: the shell strategy names it `shell:<page>:<rev>` and a
// revision is immutable by construction. Previews (`shell:preview`) and everything else
// (actions, foreign cacheIds) pass through untouched.
// …optionally followed by the layouts the render used, each with its revision (`+blog@3`), and by
// a digest of what its article lists were given (`~l1x2y3z`)
export const CACHEABLE_ID_RE = /^(shell:[A-Za-z0-9_.-]+:\d+(\+[A-Za-z0-9_.-]+@\d+)*(~l[a-z0-9]+)?|site:[A-Za-z0-9_.-]+:[a-z0-9]+)$/;

/** a SITE isolate of a project (ADR-0052/0053): its live pages, or the previews of its drafts */
const isSiteIsolate = (iso: ILineInstruction): boolean => iso.cacheId.startsWith(SITE_PREFIX) || iso.cacheId.startsWith(SITE_PREVIEW_PREFIX);
/** the LIVE site: kept at the edge, granted the published content only */
const isLiveSite = (iso: ILineInstruction): boolean => iso.cacheId.startsWith(SITE_PREFIX);
/** the engine a site isolate is composed with: `site:<engine>:<set>` */
const engineOf = (cacheId: string): string => cacheId.split(':')[1] ?? '';
/** a site's identity across its sets: `site:<engine>` — what it learned is kept under it */
const siteOf = (cacheId: string): string => cacheId.split(':').slice(0, 2).join(':');
/** a catalog entity id a site may ask for: the formula's characters, no path */
const ENTITY_ID_RE = /^_ns_[A-Za-z0-9_.-]{1,200}$/;
/** an engine a site may hand a page over to: an ssr facet's id */
const isEngineId = (id: string): boolean => ENTITY_ID_RE.test(id) && id.includes('_t_ssr_');
/** at most this many ids in one recomposition by reference */
const RECOMPOSE_REFS_MAX = 256;
// what is kept at the edge for a live page — its render — is keyed by every version it
// depends on, so nothing is ever purged; ten minutes is the safety net for a write that bypassed
// the content's generation marker (a hand edit of the store). The client copy keeps its own headers
const CACHE_STORE_CONTROL = 'public, max-age=600';
/**
 * The word a hand-over leaves at the edge, under the key of the site that handed the address
 * over: "this address is of engine X". Never an answer for a reader — the runner reads it and
 * goes to that engine's site; it lives as long as a render would (the same key, the same bound).
 */
function handOverRecord(engine: string): Response {
  return new Response(engine, { headers: { [SITE_ENGINE_HEADER]: engine, 'Cache-Control': CACHE_STORE_CONTROL } });
}
// module code is immutable within the code's generation (its key): it may live long
const ARTIFACT_STORE_CONTROL = 'public, max-age=31536000';
// the stored render's own Cache-Control, as the render chose it for the reader — the stored copy
// carries the edge's instead, and must not hand that to a browser
const RENDER_CONTROL_HEADER = 'x-mosetta-render-cache-control';

/**
 * A render kept at the edge, as a reader gets it: with the Cache-Control the render chose (none,
 * for a live page — the reader asks again next time), never the edge's own, and without the
 * cache's `age` and `last-modified`, from which a browser would guess a freshness of its own.
 */
function asServed(kept: Response): Response {
  const headers = new Headers(kept.headers);
  const own = headers.get(RENDER_CONTROL_HEADER);
  headers.delete(RENDER_CONTROL_HEADER);
  headers.delete('age');
  headers.delete('last-modified');
  if (own) headers.set('cache-control', own);
  else headers.delete('cache-control');
  return new Response(kept.body, { status: kept.status, statusText: kept.statusText, headers });
}

// Private catalog descriptor: lives next to the monolith at the formula path.
// The catalog is provider data: the runner validates the shape and uses exactly two fields.
interface IPrivateDescriptor {
  readonly id: string;
  readonly integrity?: string;
  readonly assets?: readonly string[];
}

const MODULE_PATH_RE = /^modules\/([A-Za-z0-9_.-]+)\/\1\.js$/;
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

const asDescriptor = (v: unknown): IPrivateDescriptor | null => {
  const d = v as { id?: unknown; integrity?: unknown; assets?: unknown };
  if (typeof d?.id !== 'string' || !SAFE_NAME_RE.test(d.id)) return null;
  if (d.integrity !== undefined && typeof d.integrity !== 'string') return null;
  const assets = d.assets === undefined ? [] : d.assets;
  if (!Array.isArray(assets) || assets.some((a) => typeof a !== 'string' || !SAFE_NAME_RE.test(a))) return null;
  return { id: d.id, integrity: d.integrity, assets: assets as string[] };
};

// btoa over megabytes via spread blows the stack — convert in chunks
const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
};
const sriOf = async (code: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return `sha256-${toBase64(new Uint8Array(digest))}`;
};

const withSlash = (u: string): string => (u.endsWith('/') ? u : `${u}/`);
const text = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

const errorJson = (status: number, error: Record<string, unknown>) => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const msg = (e: unknown) => String((e as Error)?.message ?? e);

// Resolves store-qualified refs against the app's registry — an instruction can only SELECT
// from registered stores, never name a URL. Credentials NEVER travel in requests: they live in
// the runner's registry (the PROVIDER LIST — dev: connectorsFromSingleOrigin, no keys;
// prod: explicit entries with S3 credentials) and never enter any isolate — an isolate reaches a
// store through a CAPABILITY the runner grants (an RPC stub, `@mosetta/stores` capability.ts).
//
// Instruction store names remain the isolates' contract: `provider-*` map to the registry's code
// stores, `content-*` — to URL VIEWS of the content store (they have their own path grammar —
// published documents, drafts; these are views, not source keys).
/**
 * A located artifact: its address (the cache key) and the way to read it. Code stores are read
 * THROUGH their provider handle — a credentialed connector (a private R2 bucket) signs the
 * request; a plain URL would be answered with a 400/403 by the store. Content views keep the
 * plain fetch: they are URL views by definition.
 */
interface ILocated {
  readonly url: string;
  read(): Promise<Response>;
  /** what the bytes must hash to (the catalog's integrity), when known */
  readonly integrity?: string;
}

class StoreResolver {
  constructor(
    private readonly manager: StoreConnectors,
    private readonly stores: IRouterStores,
    private readonly fetchImpl: typeof fetch,
    // the site's host code source: a ref that names none is its
    private readonly host: string = PRIMARY_TILE_HOST,
  ) {}

  locate(ref: IArtifactRef): ILocated | null {
    // code is read from the CODE SOURCE the ref names (ADR-0070) — a key of the runner's own
    // registry: a source it does not hold resolves to nothing
    const source = ref.provider ?? this.host;
    const viaHandle = (store: 'public-code' | 'private-code'): ILocated | null => {
      const handle = this.manager.pickIn(source, store, 'get');
      if (!handle) return null;
      const integrity = ref.integrity ? { integrity: ref.integrity } : {};
      // a web store (a CDN) is read at the address the BROWSER reads — content-addressed by the
      // integrity (`?v=`), so no cached copy of another build under the same path answers
      if (ref.integrity && handle.provider.connector.transport === 'web') {
        const url = versionedUrl(handle.urlFor(ref.path), ref.integrity);
        return { url, read: () => this.fetchImpl(url), ...integrity };
      }
      return { url: handle.urlFor(ref.path), read: () => handle.get(ref.path), ...integrity };
    };
    const plain = (url: string): ILocated => ({ url, read: () => this.fetchImpl(url) });
    switch (ref.store) {
      case 'provider-public': return viaHandle('public-code');
      case 'provider-private': return viaHandle('private-code');
      case 'content-public': return plain(this.stores.content.publicBase + ref.path);
      case 'content-private': return plain(this.stores.content.privateBase + ref.path);
      default: return null;
    }
  }
}


/**
 * An isolate's answer as it leaves the runner: without any Set-Cookie of the platform's session
 * cookie — only the trust boundary mints, clears or replaces it. Under a shared parent domain a
 * project could otherwise overwrite the platform's session, or toss one onto its neighbours.
 */
function outward(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  const ours = (line: string): boolean => line.split(';', 1)[0].split('=', 1)[0].trim() === SESSION_COOKIE;
  const foreign = cookies.some(ours);
  // the site's word to the runner that a render is degraded is not the reader's business
  if (!foreign && !response.headers.has(DEGRADED_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(DEGRADED_HEADER);
  if (foreign) {
    headers.delete('set-cookie');
    for (const line of cookies) if (!ours(line)) headers.append('set-cookie', line);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The headers an isolate sees: the request's, WITHOUT the platform's session cookie. That cookie
 * is a key — code that runs in an isolate (a render, a module's server action) could carry it off
 * and act as the visitor anywhere it is good; who the caller is arrives verified in the identity
 * header the trust boundary sets. The project's own cookies pass: they are its business. Nor do
 * the runner's own words to an isolate (a replay, a hand-over, the calling block) ever come from
 * outside, nor the host's words to the runner on who may read drafts and what a look overrides.
 */
function inwardHeaders(from: Headers): Headers {
  const headers = new Headers(from);
  for (const own of [RECOMPOSED_HEADER, SITE_ENGINE_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSE_HEADER, CONTENT_GENERATION_HEADER, BLOCK_HEADER, DRAFT_ACCESS_HEADER, PREVIEW_OVERRIDE_HEADER, ENDPOINT_HEADER, DESCRIBE_HEADER]) headers.delete(own);
  const kept = (from.get('cookie') ?? '').split(';').map((part) => part.trim())
    .filter((part) => part && part.split('=', 1)[0].trim() !== SESSION_COOKIE);
  if (kept.length) headers.set('cookie', kept.join('; '));
  else headers.delete('cookie');
  return headers;
}

/** the most the calling block may weigh as a header — settings are a block's words, not its media */
const BLOCK_WORD_MAX = 48 * 1024;

/** a version tag as Server-Timing shows it: quotes and weak marks off, short */
const shortTag = (tag: string): string => tag.replace(/W\/|"/g, '').split('+').map((part) => part.slice(0, 10)).join('+');

/**
 * What a target isolate may do with the stores its instruction names: a server action writes (where
 * the store allows it), everything else — an SSR render, a preview — reads.
 */
const modeOfIsolate = (iso: ILineInstruction): StoreIntent => (iso.cacheId.startsWith('sa:') ? 'read-write' : 'read');

/**
 * The target isolate's env: the instruction's data, plus a stub for every capability it names. The
 * runner names providers as data (`PROVIDERS` of an action, `CONTENT_PROVIDER` of a site);
 * those name capabilities by registry position (`STORE_<i>`), and the RUNNER decides what each is
 * worth — the provider from its own registry, the mode by the kind of isolate. The data cannot
 * raise a grant: it names a store, it does not say what the stub may do.
 */
function grantedEnv(iso: ILineInstruction, registry: readonly IStoreConnector[], grant: TCapabilityGrant, actionGrants: readonly IStoreConnector[] = []): Record<string, unknown> {
  const data: Record<string, unknown> = { ...(iso.data ?? {}) };
  const mode = modeOfIsolate(iso);
  // what the host grants actions only reaches an action only — a site or a preview names it in vain
  const grantable = mode === 'read-write' ? actionGrants : [];
  // the site runs every block of the project: what it reads is the PUBLISHED site, never a draft
  // (the preview of drafts is the editor's: the access gate keeps its address to editors)
  const published = isLiveSite(iso);
  const bindings: Record<string, unknown> = {};
  const bind = (entry: unknown): unknown => {
    const connector = (entry as { connector?: { transport?: unknown; binding?: unknown } } | null)?.connector;
    if (connector?.transport !== 'capability' || typeof connector.binding !== 'string') return entry;
    const index = registryIndexOf(connector.binding);
    const grantIndex = actionGrantIndexOf(connector.binding);
    const provider = index !== null ? registry[index] : grantIndex !== null ? grantable[grantIndex] : undefined;
    if (!provider) return entry; // names nothing the runner holds — parses as "not granted" inside
    const granted = effectiveMode(provider, mode);
    bindings[connector.binding] ??= grant({ provider, mode: granted, ...(published ? { published: true } : {}) });
    return { ...(entry as object), intent: granted };
  };
  if (Array.isArray(data.PROVIDERS)) data.PROVIDERS = data.PROVIDERS.map(bind);
  if (data.CONTENT_PROVIDER !== undefined) data.CONTENT_PROVIDER = bind(data.CONTENT_PROVIDER);
  return { ...data, ...bindings };
}

/**
 * The host's grant of the project's SECRETS to one server module (ADR-0068): an RPC stub answering
 * `get(name)` with the value of the narrowest scope naming it for that module. Server actions only —
 * a site or a preview runs every block of a page in one context, where a value would be anybody's.
 */
export type TSecretsGrant = (module: { readonly namespace: string; readonly name: string }) => unknown;

/** what the host grants isolates: its stores (every isolate, by kind) and its secrets (server actions only) */
interface IGrants {
  readonly store: TCapabilityGrant;
  readonly secrets: TSecretsGrant | null;
  /** what actions are granted for this request — the host's own list when it names none */
  readonly actions: readonly IStoreConnector[];
  /** set when the host named this request's own: an isolate holding them is named by them */
  readonly actionsKey: string | null;
}

const SERVER_MODULE_ID_RE = /^_ns_(.+?)_t_server_n_([A-Za-z0-9]+)_v_[A-Za-z0-9_]+$/;

/** the secrets capability of a server action's isolate — none for any other isolate, or without a grant */
function secretsEnv(iso: ILineInstruction, secrets: TSecretsGrant | null): Record<string, unknown> {
  if (!secrets || !iso.cacheId.startsWith('sa:')) return {};
  const module = SERVER_MODULE_ID_RE.exec(iso.cacheId.slice('sa:'.length));
  return module ? { SECRETS: secrets({ namespace: module[1], name: module[2] }) } : {};
}

/** the site with no catalog read yet: nothing composed, nothing linked */
const EMPTY_FTD: IFactoryTileDescriptor = { entities: [], catalog: {}, graph: graphOf({}) };

export class FactoryGate {
  private readonly fetchImpl: typeof fetch;

  // the serviceability registry: which content buckets this runner serves. Keys for private
  // stores live HERE (config), never in requests. v1: the single configured origin, no keys (dev);
  // the platform grows this into a tenant registry.
  private readonly registry: Set<string>;

  // bounded caches: artifact texts per epoch|url (LRU), the catalog and roots per selector. Isolates
  // themselves are cached by the Worker Loader under epoch-qualified names — a provider rebuild
  // bumps the epoch, so EVERYTHING (monoliths, ssr, sites) is fresh after a rebuild.

  private readonly artifacts = new Map<string, string>();

  private readonly binaries = new Map<string, ArrayBuffer>();

  // ETags of the two catalogs, per store — together the provider's generation (see tileGenerationFor)
  private readonly descriptorTags = new Map<string, string>();

  // the generation as last asked, and when — reused within `epochTtlMs` (0: asked every request)
  private lastEpoch: { at: number; epoch: string } | null = null;

  // the content generation marker's ETag as last seen, per selector (see blueprintGenerationFor)
  private readonly generations = new Map<string, string>();

  // the isolates this runner composed, by name: a warm one is reached without fetching its code
  // again (the loader holds it; if it dropped it, the loader asks the factory, which composes)
  private readonly composed = new Set<string>();

  // compositions under way, by isolate name, and since when: a concurrent cold request waits for
  // one to land instead of composing the same isolate again (a publish or a deploy sends every
  // request of a busy site to the same new isolate at once). It waits by LOOKING, not by awaiting
  // the other request's promise: I/O started by one request dies with it — a request cancelled
  // mid-composition would leave every waiter hanging until the runtime kills them
  private readonly composing = new Map<string, number>();

  /**
   * What each site learned by recomposition (ADR-0052): the module ids its pages needed beyond
   * the set the runner composed, by `scope|selector:epoch:site:<engine>` — every later isolate of
   * the site is born with them. A new code epoch starts from nothing (the ids are of that code).
   */
  private readonly learned = new Map<string, Set<string>>();

  /** the public catalog parsed, per selector, for the code epoch it was read at */
  private readonly siteTileDescriptors = new Map<string, { epoch: string; snap: IFactoryTileDescriptor }>();

  /** the project's roots, per selector, for the content generation they were read at */
  private readonly siteManifests = new Map<string, { generation: string; roots: IBlueprintManifest }>();

  /** the query parameters the project's pages do not see (its content config), per generation */
  private readonly siteIgnoredQuery = new Map<string, { generation: string; ignored: readonly string[] }>();

  /**
   * The engine an ADDRESS was handed over to (ADR-0053): a page whose root is of another ssr
   * facet than the site's default — its requests go to that engine's site from the start.
   */
  private readonly engines = new Map<string, string>();

  /** the block a server action is called from, read where the call says it is (its pages' revisions kept) */
  private readonly blocks = new BlockReader();

  // what each server module offers (its actions and handlers), per code epoch: asked of the
  // module once, kept while its code stays the same
  private readonly descriptions = new Map<string, IModuleDescription | null>();

  /**
   * The blocks a page draft takes from drafts of the site's palettes (ADR-0076) — of the draft a
   * request previews (its token), or the draft a server action is called from (its origin) — or
   * null: no draft, none taken. Read anew every time: a draft changes under its id.
   */
  private async pageDraftOverridesOf(request: Request, manager: StoreConnectors): Promise<string | null> {
    const url = new URL(request.url);
    const reads = request.method === 'GET' || request.method === 'HEAD';
    const origin = reads ? null : request.headers.get(BLOCK_ORIGIN_HEADER);
    const token = reads ? url.searchParams.get('previewToken') : origin ? new URLSearchParams(origin).get('preview') : null;
    const target = token ? parsePreviewToken(token) : null;
    if (!target || target.kind !== 'pages' || target.rev !== undefined) return null;
    const content = manager.pick('content', 'get');
    if (!content) return null;
    try {
      const res = await content.get(previewDocPath(target));
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const doc = await res.json() as { previewOverride?: unknown };
      return typeof doc.previewOverride === 'string' && doc.previewOverride ? doc.previewOverride : null;
    } catch {
      return null;
    }
  }

  constructor(
    private readonly loader: IWorkerLoader | null,
    private readonly defaultOrigin: string,
    fetchImpl?: typeof fetch,
    // explicit provider registry (with credentials, from the installation env) for the DEFAULT
    // origin; without it the registry is derived by the single-origin formula
    private readonly explicitRegistry: readonly IStoreConnector[] | null = null,
    // the edge cache of live page renders (revision-keyed); null → every request renders
    private readonly mosaicCache: IResponseCache | null = null,
    // WHOSE isolates these are: the Worker Loader caches isolates by name for the whole host, and
    // an isolate's env carries its project's store grants — two projects served by one host (the
    // platform's shared worker) must never share a name. '' for a host that serves one project.
    private readonly scope: string = '',
    // how long the provider's generation, once asked, is taken as known: two catalog requests
    // saved on every request, a deploy seen that much later. 0 — asked on every request (dev, tests)
    private readonly epochTtlMs: number = 0,
    // what the host grants SERVER ACTIONS only — stores they write on its behalf (a platform's API
    // publishing code), never read by the runner for its own modules; an action finds each by name
    private readonly actionGrants: readonly IStoreConnector[] = [],
  ) {
    // bind to globalThis — workerd is strict about method-call invocation of the global fetch
    this.fetchImpl = (fetchImpl ?? fetch).bind(globalThis);
    this.registry = new Set(defaultOrigin ? [withSlash(defaultOrigin)] : []);
  }

  /** the bindings-only construction: registry from PROVIDERS (JSON text) when the install names one */
  static fromEnv(env: IRenderEnv, mosaicCache: IResponseCache | null = null): FactoryGate {
    let registry: IStoreConnector[] = [];
    if (env.PROVIDERS) {
      try {
        registry = parseStoreConnectors(JSON.parse(env.PROVIDERS));
      } catch { /* malformed env — same as no registry: the single-origin derivation applies */ }
    }
    return new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', undefined, registry.length ? registry : null, mosaicCache);
  }

  /**
   * `grant` turns a store grant into an RPC stub an isolate's env can carry — the host passes
   * `(g) => ctx.exports.<StoreCapability entrypoint>({ props: g })`. Without it (tests, in-process
   * fake loaders) the grant is the capability object itself: the same checks, no RPC hop — and a
   * real Worker Loader refuses to carry it, so a host that forgets fails loudly, never leaks.
   */
  /**
   * `waitUntil` — the host's way to finish work after the answer left (a Worker's
   * `ctx.waitUntil`): keeping a render at the edge reads its whole body, which the answer streams.
   * Without it (node, tests) the work just runs on.
   */
  /**
   * `secrets` — the host's grant of the project's secrets to a server module (an RPC stub per
   * module). Without it an action's isolate has none: asking for one fails, saying so.
   */
  /**
   * `actionGrants` — what this request's action alone is granted, in place of the host's list (a
   * platform API publishing into the one tile palette the caller may publish into). An isolate is
   * named by what it was granted: two requests granted differently never share one.
   */
  async fetch(request: Request, _env?: IRenderEnv, grant?: TCapabilityGrant, waitUntil?: (work: Promise<unknown>) => void, secrets?: TSecretsGrant, actionGrants?: readonly IStoreConnector[]): Promise<Response> {
    const timing = new ServerTiming();
    const grants: IGrants = {
      store: grant ?? ((g) => new StoreCapabilityCore(g, this.fetchImpl)),
      secrets: secrets ?? null,
      actions: actionGrants ?? this.actionGrants,
      actionsKey: actionGrants ? actionGrants.map((g) => g.name).sort().join(',') : null,
    };
    const answer = outward(await this.serve(request, grants, timing, waitUntil ?? ((work) => void work)));
    // no answer may be kept by a browser longer than the bound — whatever the isolate said
    const bounded = withBoundedBrowserCaching(answer);
    if (bounded !== answer) {
      console.warn(`[mosetta factory gate] browser caching bounded for ${new URL(request.url).pathname}: ${answer.headers.get('cache-control') ?? answer.headers.get('expires') ?? `${answer.status} without Cache-Control`}`);
    }
    return withServerTiming(bounded, timing);
  }

  private async serve(request: Request, grants: IGrants, timing: ServerTiming, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
    const { pathname } = new URL(request.url);
    // socket readiness — answered by the runner itself (the code may not even be fetchable yet)
    if (pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });

    // map the request to the app's stores. The header is a SELECTOR only — the runner
    // serves exactly the buckets in its own registry (and holds their keys itself); an
    // unregistered URL is simply not served. v1 registry = the single configured origin.
    const headerOrigin = request.headers.get(PROVIDER_HEADER);
    const origin = headerOrigin ?? this.defaultOrigin;
    if (!origin) return text(502, 'mosetta factory gate: no provider (header or DEFAULT_PROVIDER_ORIGIN)');
    if (!this.registry.has(withSlash(origin))) {
      return text(403, `mosetta factory gate: bucket not served here (${origin})`);
    }
    const stores = storesFromSingleOrigin(origin);
    // the runner's registry: the explicit list from the installation env (with credentials) for
    // the default origin, otherwise derived from the origin. The registry is built HERE, never
    // asked from the target.
    let registry = this.explicitRegistry?.length && withSlash(origin) === withSlash(this.defaultOrigin)
      ? this.explicitRegistry
      : connectorsFromSingleOrigin(origin);
    // a look with some blocks taken from drafts of the site's palettes (ADR-0076) — the host's word:
    // the drafts are code sources of this request only, laid over their palettes
    // — and a page DRAFT's own: the blocks its author took from drafts, shown in its previews (the
    // tab's rules win over the page's for a block both name)
    const tab = parsePreviewOverride(request.headers.get(PREVIEW_OVERRIDE_HEADER));
    const page = await this.pageDraftOverridesOf(request, new StoreConnectors(registry, this.fetchImpl));
    const override = page ? parsePreviewOverride([page, tab?.key].filter(Boolean).join(',')) : tab;
    const ownSources = tileHostsOf(registry);
    if (override) registry = [...registry, ...draftConnectorsOf(registry, override)];
    const manager = new StoreConnectors(registry, this.fetchImpl);
    // the site's code sources (ADR-0070): the host first, then the rest — catalogs of every one
    const sources = tileHostsOf(registry);
    const resolver = new StoreResolver(manager, stores, this.fetchImpl, sources[0] ?? PRIMARY_TILE_HOST);

    if (!this.loader) return text(501, 'mosetta factory gate: no Worker Loader binding (LOADER)');

    // freshness epoch: dev probes the provider's version counter (bumps on every rebuild);
    // no probe (prod S3) → a 30s time bucket as the TTL. Beside it, where answers are kept (an
    // edge cache), the content's generation — what a kept answer of the live site is valid for
    const selector = withSlash(origin);
    const [epoch, generation] = await Promise.all([
      timing.measure('epoch', () => this.tileGenerationFor(manager, ownSources)),
      this.mosaicCache ? timing.measure('generation', () => this.blueprintGenerationFor(manager, selector)) : Promise.resolve(null),
    ]);
    // which versions answered — what to compare with the store when an answer looks stale
    timing.add('versions', 0, `code=${shortTag(epoch)} content=${generation ? shortTag(generation) : 'none'}`);

    // WHERE THE REQUEST GOES (ADR-0053) — decided here, from data the runner holds: a server
    // action by its path, the preview of a draft by its token, every other address a page of the
    // project's SITE (which answers its 404, 410, robots and sitemap itself)
    const asked = new URL(request.url);
    const action = asked.pathname.startsWith(ACTION_ROUTE_PREFIX);
    // a page's address as the site renders it and the edge keeps it: the parameters the project
    // ignores taken off, the rest in one order — one page, one render, one kept copy
    const url = action ? asked : normalizedSiteUrl(asked, await this.ignoredQueryFor(manager, selector, generation));
    const preview = url.searchParams.has('previewToken');
    const address = `${this.scope}|${selector}:${epoch}:${preview ? 'preview' : 'live'}:${url.pathname}`;
    // the distributions this project disconnected — the platform's Worker says, per request
    const disabled = disabledDistributionsOf(request.headers);
    let iso: ILineInstruction;
    // the block a server action is called from, as the page holds it — its settings vouched for
    let block: IBlock | null = null;
    // an ADDRESS of the site the request came to (siteEndpoints.ts): a module's handler answers it whole
    let endpointWord: string | null = null;
    // what the site's modules offer — its editors ask (the workbench's API and palettes)
    if (action && url.pathname === ACTION_ROUTE_PREFIX && request.headers.get(DRAFT_ACCESS_HEADER) === '1') {
      const snap = await timing.measure('catalog', () => this.tileDescriptorFor(manager, registry, selector, epoch));
      return this.offeredBy(snap, request, registry, disabled, grants, resolver, selector, epoch, timing);
    }
    // read once for both: an address is looked for in them, the site is composed from them (undefined
    // — not read here; null — the store failed, and is not asked twice in one request)
    const written = !action && !preview ? await this.blueprintManifestFor(manager, selector, generation) : undefined;
    const matched = written ? matchEndpoint(written, url) : null;
    if (matched) {
      const snap = await timing.measure('catalog', () => this.tileDescriptorFor(manager, registry, selector, epoch));
      // the editor's own modules (the content tools) at their latest, the site's as published
      const endpoint = ledEndpoint(matched, serverToolLeadOf(snap?.catalog ?? {}, snap?.privateTileHostOf?.keys() ?? []));
      if (endpoint.entry.kind === 'mcp') {
        const describe = (module: string) => this.describeModule(module, snap, request, registry, disabled, grants, resolver, selector, epoch, timing);
        const call = async (module: string, actionName: string, input: unknown): Promise<Response> => {
          const path = serverActionRoute(module, actionName);
          const line = actionLineInstruction(path, registry, disabled, grants.actions, snap);
          if (line instanceof Response) return line;
          const headers = inwardHeaders(request.headers);
          headers.set('content-type', 'application/json');
          headers.delete('content-length');
          const body = JSON.stringify(input ?? {});
          return this.runLearning(line, () => new Request(new URL(path, url).toString(), { method: 'POST', headers, body }), {}, resolver, selector, epoch, registry, grants, timing);
        };
        return serveMcpEndpoint(request, endpoint, { describe, call }, request.headers.has(IDENTITY_HEADER));
      }
      const line = actionLineInstruction(serverActionRoute(endpoint.entry.module!, endpoint.entry.handler!), registry, disabled, grants.actions, snap);
      if (line instanceof Response) return line;
      iso = line;
      endpointWord = encodeEndpoint(endpointCallOf(endpoint));
    } else if (action) {
      // a module runs only when the site's catalogs name it, read from the source that holds it
      const snap = await timing.measure('catalog', () => this.tileDescriptorFor(manager, registry, selector, epoch, override));
      const instruction = actionLineInstruction(url.pathname, registry, disabled, grants.actions, snap);
      if (instruction instanceof Response) return instruction;
      iso = instruction;
      const from = request.headers.get(BLOCK_ORIGIN_HEADER);
      const content = from ? manager.pick('content', 'get') : null;
      if (from && content) {
        const fullId = url.pathname.slice(ACTION_ROUTE_PREFIX.length).split('/').filter(Boolean)[0];
        const draftAccess = request.headers.get(DRAFT_ACCESS_HEADER) === '1';
        block = await timing.measure('block', () => this.blocks.read(from, fullId, (key) => content.get(key), { store: selector, draftAccess, generation, overrides: snap?.overrides }));
      }
    } else {
      const site = await timing.measure('route', () => this.siteFor(manager, selector, epoch, generation, registry, preview, this.engines.get(address) ?? null, url, disabled, override, tab?.key ?? null, written));
      if (site instanceof Response) return site;
      iso = site;
    }
    // the body is buffered BEFORE dispatching: a recompose response requires REPLAYING the
    // original request into a second composition — a stream cannot be replayed
    const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
    // the live site is told the content generation this request was read at: it keeps what it
    // read while the generation stays the same (it is named by its code, not by the content)
    const vouched = !action && !preview ? generation : null;
    let blockWord = block ? encodeBlock(block) : null;
    if (blockWord && blockWord.length > BLOCK_WORD_MAX) {
      console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${blockWord.length} bytes) — the action is told of no block`);
      blockWord = null;
    }
    const replay = (flags: { recomposed?: boolean; engine?: string | null }) => {
      const headers = inwardHeaders(request.headers);
      if (flags.recomposed) headers.set(RECOMPOSED_HEADER, '1');
      if (flags.engine) headers.set(SITE_ENGINE_HEADER, flags.engine);
      if (vouched) headers.set(CONTENT_GENERATION_HEADER, vouched);
      if (blockWord) headers.set(BLOCK_HEADER, blockWord);
      if (endpointWord) headers.set(ENDPOINT_HEADER, endpointWord);
      // a page's render never learns the person's roles (pageCallerWord)
      if (isSiteIsolate(iso)) {
        const who = pageCallerWord(headers.get(IDENTITY_HEADER));
        if (who) headers.set(IDENTITY_HEADER, who);
        else headers.delete(IDENTITY_HEADER);
      }
      return new Request(url.toString(), { method: request.method, headers, body });
    };

    // a live page's render is served from the edge cache under the site's set AND the content's
    // generation — nothing is ever purged: a publish changes the generation, a deploy the epoch
    // (the html pins every artifact by integrity: artifacts rebuilt under the same versioned
    // address would be refused by the browser against a page cached before the deploy)
    // no generation known (a store without the marker): nothing kept — a copy could not be told stale
    // the site's icon the host handed over is part of the render (the head's link): a copy kept
    // under one icon never answers for another
    const icon = request.headers.get(SITE_ICON_HEADER);
    const keyOf = (target: ILineInstruction) => (generation && !override && CACHEABLE_ID_RE.test(target.cacheId)
      ? this.cacheKeyFor(request.method, url, target, epoch, icon ? `${generation}@${iconTagOf(icon)}` : generation)
      : null);
    const keptAt = async (key: Request | null): Promise<Response | null> => {
      if (!key) return null;
      return (await timing.measure('cache', () => this.mosaicCache!.match(key).catch(() => undefined))) ?? null;
    };
    let cacheKey = keyOf(iso);
    // the engine this request was HANDED to: the site of it renders the page whatever (hop = 1)
    let engine: string | null = null;
    /**
     * The address is of another engine (its page's root names another ssr facet): remembered,
     * replayed in that engine's site — whose render may be kept at the edge already. A Response —
     * the answer (that kept render, or a refusal); null — render it.
     */
    const moveTo = async (next: string): Promise<Response | null> => {
      if (!isEngineId(next)) return text(502, `mosetta factory gate: bad engine hand-over (${next})`);
      this.engines.set(address, next);
      if (this.engines.size > ARTIFACT_LRU * 8) this.engines.delete(this.engines.keys().next().value!);
      const handed = await this.siteFor(manager, selector, epoch, generation, registry, preview, next, url, disabledDistributionsOf(request.headers), override, tab?.key ?? null);
      if (handed instanceof Response) return handed;
      iso = handed;
      engine = next;
      cacheKey = keyOf(iso);
      const found = await keptAt(cacheKey);
      return found && !found.headers.has(SITE_ENGINE_HEADER) ? asServed(found) : null;
    };

    const found = await keptAt(cacheKey);
    if (found) {
      // a render, or the WORD a neighbouring instance kept here: "this address is of engine X" —
      // straight there, the site of this engine is not woken
      const word = found.headers.get(SITE_ENGINE_HEADER);
      if (word === null) return asServed(found);
      // read, not cancelled: a cache's copy may be one branch of a tee, whose cancel waits for the other
      await found.text();
      const moved = await moveTo(word);
      if (moved) return moved;
    }

    let answer = await this.runLearning(iso, replay, engine ? { engine } : {}, resolver, selector, epoch, registry, grants, timing, override?.key ?? null);
    if (engine === null && isSiteIsolate(iso) && answer.headers.has(SITE_ENGINE_HEADER)) {
      const word = answer.headers.get(SITE_ENGINE_HEADER) ?? '';
      await answer.body?.cancel();
      // the word is kept where this site's render would be: the next instance to see the address
      // learns its engine from the edge, without waking this site
      if (cacheKey && isEngineId(word)) waitUntil(this.mosaicCache!.put(cacheKey, handOverRecord(word)).catch(() => undefined));
      const moved = await moveTo(word);
      if (moved) return moved;
      answer = await this.runLearning(iso, replay, { engine }, resolver, selector, epoch, registry, grants, timing, override?.key ?? null);
      if (answer.headers.has(SITE_ENGINE_HEADER)) return text(502, 'mosetta factory gate: engine hand-over limit (1) exceeded');
    }
    // kept at the edge: a whole page as published — not a degraded render (a fallback, a missing
    // module, a head shipped before its actions settled), not what the render itself marked private
    const keepable = answer.status === 200 && !answer.headers.has(RECOMPOSE_HEADER) && !answer.headers.has(RECOMPOSE_REFS_HEADER)
      && !answer.headers.has(SITE_ENGINE_HEADER) && !answer.headers.has(DEGRADED_HEADER)
      && !/\b(private|no-store)\b/i.test(answer.headers.get('cache-control') ?? '');
    if (cacheKey && keepable) {
      // the stored copy carries its own freshness; the client's copy keeps the headers the render
      // chose. put() reads the whole body — it must not hold the streamed answer back, so the
      // host finishes it after the answer left
      const stored = new Response(answer.clone().body, answer);
      stored.headers.set(RENDER_CONTROL_HEADER, answer.headers.get('cache-control') ?? '');
      stored.headers.set('Cache-Control', CACHE_STORE_CONTROL);
      const key = cacheKey;
      waitUntil(this.mosaicCache!.put(key, stored).catch(() => undefined));
    }
    return answer;
  }

  /**
   * One isolate's answer, with what it may ask the runner for on the way: a SITE is born with
   * what it learned and asks for what its page lacks BY REFERENCE (ids of the catalog); any
   * isolate may hand modules of its own making back (the tar recomposition of a build action).
   * Either way the request is replayed once in the grown composition (hop = 1).
   */
  private async runLearning(
    iso: ILineInstruction,
    replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request,
    flags: { engine?: string | null },
    resolver: StoreResolver,
    selector: string,
    epoch: string,
    registry: readonly IStoreConnector[],
    grants: IGrants,
    timing: ServerTiming,
    // the overrides of a look (ADR-0076): its catalog is its own, and so is what its site learns
    look: string | null = null,
  ): Promise<Response> {
    const catalogAt = look ? `${selector}|${look}` : selector;
    const learnedKey = isSiteIsolate(iso) ? `${this.scope}|${catalogAt}:${epoch}:${siteOf(iso.cacheId)}` : null;
    const learnedNow = learnedKey ? await this.learnedModules(learnedKey, resolver, epoch, catalogAt) : null;
    const first = await this.runLine(iso, replay(flags), resolver, selector, epoch, registry, grants, learnedNow?.modules ?? null, timing, learnedNow?.key ?? null);
    if (learnedKey && first.headers.has(RECOMPOSE_REFS_HEADER)) {
      let ids: string[];
      try {
        ids = this.parseRecomposeRefs(new TextDecoder().decode(await readCapped(first, RECOMPOSE_REFS_MAX_BYTES)));
      } catch (e) {
        return text(502, `mosetta factory gate: bad recompose request (${msg(e)})`);
      }
      const known = this.learned.get(learnedKey) ?? new Set<string>();
      for (const id of ids) known.add(id);
      this.learned.set(learnedKey, known);
      if (this.learned.size > ARTIFACT_LRU) this.learned.delete(this.learned.keys().next().value!);
      const grown = await this.learnedModules(learnedKey, resolver, epoch, catalogAt);
      timing.add('recompose', 0, `learned=${grown?.ids.length ?? 0}`);
      const second = await this.runLine(iso, replay({ ...flags, recomposed: true }), resolver, selector, epoch, registry, grants, grown?.modules ?? null, timing, grown?.key ?? null);
      if (second.headers.has(RECOMPOSE_REFS_HEADER) || second.headers.has(RECOMPOSE_HEADER)) {
        return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
      }
      return second;
    }
    if (!first.headers.has(RECOMPOSE_HEADER)) return first;
    // the tar recomposition is a server action's (a build action hands its modules back); a site
    // has no business sending code — it asks by reference
    if (!iso.cacheId.startsWith('sa:')) {
      await first.body?.cancel();
      return text(502, 'mosetta factory gate: a recomposition with code comes from a server action only');
    }
    // the reported modules are UNTRUSTED — validate names/size, same profile
    let extra: Record<string, TWorkerModule>;
    try {
      extra = this.parseRecompose(await readCapped(first, RECOMPOSE_MAX_BYTES));
    } catch (e) {
      return text(502, `mosetta factory gate: bad recompose payload (${msg(e)})`);
    }
    const second = await this.runLine(iso, replay({ ...flags, recomposed: true }), resolver, selector, epoch, registry, grants, extra, timing);
    if (second.headers.has(RECOMPOSE_HEADER)) {
      return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
    }
    return second;
  }

  /**
   * The SITE's composition for a request (ADR-0053): the project's engine — the one an address
   * was handed over to, else the root most published pages use — and the closure of what its
   * pages and the prefabs name. A preview of a project with nothing published yet takes the
   * engine of its own draft's root.
   */
  /**
   * What one server module of the site offers, asked of the module itself (DESCRIBE_HEADER) once per
   * code epoch. Null — the site's catalogs do not name it, or it cannot say (a module built before
   * modules could describe themselves answers its question as an action it does not have).
   */
  private async describeModule(module: string, snap: IFactoryTileDescriptor | null, request: Request, registry: readonly IStoreConnector[], disabled: readonly string[], grants: IGrants, resolver: StoreResolver, selector: string, epoch: string, timing: ServerTiming): Promise<IModuleDescription | null> {
    const key = `${this.scope}|${selector}:${epoch}:${module}`;
    if (this.descriptions.has(key)) return this.descriptions.get(key)!;
    const path = serverActionRoute(module, 'describe');
    const line = actionLineInstruction(path, registry, disabled, grants.actions, snap);
    if (line instanceof Response) {
      await line.body?.cancel();
      return null;
    }
    const asked = () => new Request(new URL(path, request.url).toString(), { method: 'POST', headers: { [DESCRIBE_HEADER]: '1', 'content-type': 'application/json' }, body: '{}' });
    let described: IModuleDescription | null = null;
    try {
      const res = await this.runLearning(line, asked, {}, resolver, selector, epoch, registry, grants, timing);
      const body = res.ok ? await res.json() as Partial<IModuleDescription> : null;
      if (!res.ok) await res.body?.cancel();
      if (body && Array.isArray(body.actions) && Array.isArray(body.handlers)) described = { actions: body.actions, handlers: body.handlers };
    } catch {
      described = null;
    }
    this.descriptions.set(key, described);
    if (this.descriptions.size > ARTIFACT_LRU) this.descriptions.delete(this.descriptions.keys().next().value!);
    return described;
  }

  /**
   * What the site's server modules offer — every module its catalogs name (a disconnected
   * distribution's none), each with its actions and handlers: what the workbench shows its editors
   * to point an address at, to put on an assistant's address as a tool.
   */
  private async offeredBy(snap: IFactoryTileDescriptor | null, request: Request, registry: readonly IStoreConnector[], disabled: readonly string[], grants: IGrants, resolver: StoreResolver, selector: string, epoch: string, timing: ServerTiming): Promise<Response> {
    const modules = [...(snap?.privateTileHostOf?.keys() ?? [])]
      .filter((id) => /_t_server_/.test(id) && !disabled.some((ns) => id.startsWith(`_ns_${ns}_t_`)))
      .sort();
    const described = await Promise.all(modules.map(async (module) => ({ module, offers: await this.describeModule(module, snap, request, registry, disabled, grants, resolver, selector, epoch, timing) })));
    const body = {
      modules: described.map(({ module, offers }) => ({ module, actions: offers?.actions ?? [], handlers: offers?.handlers ?? [], ...(offers ? {} : { unknown: true }) })),
    };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  private async siteFor(
    manager: StoreConnectors,
    selector: string,
    epoch: string,
    generation: string | null,
    registry: readonly IStoreConnector[],
    preview: boolean,
    engine: string | null,
    url: URL,
    disabled: readonly string[] = [],
    override: IPreviewOverride | null = null,
    // the tab's own look — what the page's blocks call their actions with
    look: string | null = null,
    // the roots this request read already (an address was looked for in them): null — their store
    // failed for it; undefined — not read yet
    readAlready?: IBlueprintManifest | null,
  ): Promise<ILineInstruction | Response> {
    const [read, written] = await Promise.all([this.tileDescriptorFor(manager, registry, selector, epoch, override), readAlready !== undefined ? readAlready : this.blueprintManifestFor(manager, selector, generation)]);
    const snap = read ?? EMPTY_FTD;
    if (!written) return text(503, 'mosetta factory gate: the content store did not answer — try again');
    // the pages' tools at their latest: the engine is the newest editor's, whatever root a page names;
    // in a look with overrides, the blocks overridden at their drafts
    const roots = manifestAtLatestTools(written, snap.catalog, snap.overrides);
    const chosen = engine ?? defaultRootRendererOf(roots) ?? (preview ? await this.previewRootRenderer(manager, url, snap.catalog) : null);
    if (!chosen) return text(404, 'mosetta factory gate: nothing is published here');
    return siteLineInstruction({ engine: chosen, preview, set: siteLineSet(roots, snap, chosen, disabled), registry, snap, disabled, ...(override && snap.overrides ? { override: { key: override.key, overrides: snap.overrides, look } } : {}) });
  }

  /**
   * The site's catalogs, read once per code epoch: every code source's public and private one,
   * merged (ADR-0070 — a namespace is one source's, a package the first source's that has it).
   * A store that FAILED is not "there is no catalog": what was read before serves, and nothing is
   * kept, so the next request reads again (a failure kept for the whole epoch made every page ship
   * without its boot scripts until the next deploy); with nothing read before — null.
   */
  private async tileDescriptorFor(manager: StoreConnectors, registry: readonly IStoreConnector[], selector: string, epoch: string, override: IPreviewOverride | null = null): Promise<IFactoryTileDescriptor | null> {
    // a look with overrides is a catalog of its own: the site's, its drafts laid over
    const at = override ? `${selector}|${override.key}` : selector;
    const kept = this.siteTileDescriptors.get(at);
    if (kept && kept.epoch === epoch) return kept.snap;
    const read = async (source: string, store: 'public-code' | 'private-code'): Promise<ITileDescriptor[] | null> => {
      const handle = manager.pickIn(source, store, 'get');
      if (!handle) return [];
      try {
        const res = await handle.get('modules.json');
        if (res.ok) {
          const parsed: unknown = await res.json();
          return Array.isArray(parsed) ? parsed as ITileDescriptor[] : null;
        }
        await res.body?.cancel();
        return res.status === 404 ? [] : null;
      } catch {
        return null;
      }
    };
    // a draft is laid over its palette (ADR-0076): what its rules name, nothing else of it
    const draftOf = new Map((override?.rules ?? []).map((rule) => [draftSourceOf(rule.namespace, rule.draft), rule]));
    const sources = tileHostsOf(registry);
    const parts = await Promise.all(sources.map(async (key): Promise<{ key: string; public: ITileDescriptor[] | null; private: ITileDescriptor[] | null; over?: string }> => {
      const [pub, priv] = await Promise.all([read(key, 'public-code'), read(key, 'private-code')]);
      const draft = draftOf.get(key);
      if (!draft || pub === null || priv === null) return { key, public: pub, private: priv };
      return { key, ...overlayOf(override!, draft.namespace, draft.draft, { public: pub, private: priv }), over: draft.namespace };
    }));
    if (parts.some((part) => part.public === null || part.private === null)) return kept?.snap ?? null;
    const merged = mergeTileHosts(parts.map((part) => ({ key: part.key, public: part.public!, private: part.private!, ...(part.over ? { over: part.over } : {}) })));
    for (const warning of merged.warnings) console.warn(`[mosetta factory gate] ${selector}: ${warning}`);
    const catalog = tileDescriptorsOf(merged.public.entities);
    const overlays = parts.filter((part) => part.over);
    const snap: IFactoryTileDescriptor = {
      entities: merged.public.entities,
      catalog,
      graph: graphOf(catalog),
      sources: sources.map((key) => ({ key, publicBase: publicBaseOf(registry, key), ...(draftOf.has(key) ? { overlay: true } : {}) })),
      privateTileHostOf: merged.private.tileHostOf,
      ...(override ? { overrides: overridesOf(overlays.map((part) => ({ public: part.public! }))) } : {}),
    };
    // a draft not there (evicted, not written yet) is read again next time
    if (overlays.some((part) => !part.public!.length)) return snap;
    this.siteTileDescriptors.set(at, { epoch, snap });
    if (this.siteTileDescriptors.size > 8) this.siteTileDescriptors.delete(this.siteTileDescriptors.keys().next().value!);
    return snap;
  }

  /**
   * The project's roots, kept for the content generation they were read at (none known — read
   * anew). A store that FAILED is not "nothing published": the roots read before serve, nothing is
   * kept; with none read before — null (the request is answered 503, the next one reads again).
   */
  private async blueprintManifestFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<IBlueprintManifest | null> {
    const kept = this.siteManifests.get(selector);
    if (generation && kept && kept.generation === generation) return kept.roots;
    const get = manager.pick('content', 'get');
    const list = manager.pick('content', 'list');
    if (!get || !list) return { v: 1, pages: {}, prefabs: {} };
    let roots: IBlueprintManifest;
    try {
      roots = await blueprintManifestOf({ get: (key) => get.get(key), list: (prefix) => list.list(prefix) });
    } catch (e) {
      if (!(e instanceof BlueprintManifestUnreadable)) throw e;
      console.warn(`[mosetta factory gate] blueprint manifest unreadable (${e.message}) — ${kept ? 'the previous ones serve' : 'nothing to serve from'}`);
      return kept?.roots ?? null;
    }
    if (generation) {
      this.siteManifests.set(selector, { generation, roots });
      if (this.siteManifests.size > 8) this.siteManifests.delete(this.siteManifests.keys().next().value!);
    }
    return roots;
  }

  /**
   * The query parameters the project's pages do not see — its content config (`config.json`),
   * read once per content generation (none known — read anew). Unreadable → the defaults.
   */
  private async ignoredQueryFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<readonly string[]> {
    const kept = this.siteIgnoredQuery.get(selector);
    if (generation && kept && kept.generation === generation) return kept.ignored;
    let config: unknown = null;
    let unreadable = false;
    const get = manager.pick('content', 'get');
    try {
      const res = get ? await get.get(CONFIG_PATH) : null;
      if (res?.ok) {
        config = await res.json();
      } else {
        await res?.body?.cancel();
        unreadable = res !== null && res.status !== 404;
      }
    } catch {
      unreadable = true;
    }
    // a store that failed: the list read before (or the defaults), and nothing kept
    if (unreadable) return kept?.ignored ?? ignoredQueryOf(null);
    const ignored = ignoredQueryOf(config);
    if (generation) {
      this.siteIgnoredQuery.set(selector, { generation, ignored });
      if (this.siteIgnoredQuery.size > 8) this.siteIgnoredQuery.delete(this.siteIgnoredQuery.keys().next().value!);
    }
    return ignored;
  }

  /** the engine of a previewed draft's own root (a project with nothing published names none) */
  private async previewRootRenderer(manager: StoreConnectors, url: URL, catalog: TTileDescriptors): Promise<string | null> {
    const target = parsePreviewToken(url.searchParams.get('previewToken') ?? '');
    const get = manager.pick('content', 'get');
    if (!target || !get) return null;
    try {
      const res = await get.get(previewDocPath(target));
      if (!res.ok) return null;
      const doc = (await res.json()) as { reference?: unknown; root?: { reference?: unknown } };
      return ssrFullIdOf(toolLeadOf(catalog)(target.kind === 'prefabs' ? doc.root?.reference : doc.reference));
    } catch {
      return null;
    }
  }

  /**
   * The content's GENERATION MARKER (`generation.json`, rewritten by every publish and deletion),
   * conditionally: its ETag, or null when the store keeps none (dev) or cannot be read — then no
   * answer is kept or reused.
   */
  private async blueprintGenerationFor(manager: StoreConnectors, selector: string): Promise<string | null> {
    const handle = manager.pick('content', 'conditionalGet');
    if (!handle) return null;
    const known = this.generations.get(selector) ?? null;
    try {
      const res = await handle.conditionalGet(GENERATION_PATH, known);
      const tag = res.status === 304 && known ? known : res.ok ? res.headers.get('ETag') : null;
      await res.body?.cancel();
      if (tag) this.generations.set(selector, tag);
      else this.generations.delete(selector);
      return tag;
    } catch {
      return null;
    }
  }

  // GET + a cache + a live-site cacheId → the key is the page's (normalized) address plus the
  // site's set, the code's epoch and the content's generation. A key carrying all three needs no
  // purge; the Cache API demands a GET request.
  private cacheKeyFor(method: string, address: URL, iso: ILineInstruction, epoch: string, content: string | null): Request | null {
    if (!this.mosaicCache || method !== 'GET' || !CACHEABLE_ID_RE.test(iso.cacheId)) return null;
    const url = new URL(address);
    url.searchParams.set(CACHE_KEY_PARAM, `${iso.cacheId}@${epoch}${content ? `@${content}` : ''}`);
    return new Request(url.toString(), { method: 'GET' });
  }

  /** a recomposition by reference: `{ ids }` — catalog entity ids, bounded, nothing else */
  private parseRecomposeRefs(body: string): string[] {
    if (body.length > 64 * 1024) throw new Error('request too large');
    const parsed = JSON.parse(body) as { ids?: unknown };
    if (!Array.isArray(parsed.ids) || parsed.ids.length === 0) throw new Error('no ids');
    if (parsed.ids.length > RECOMPOSE_REFS_MAX) throw new Error(`more than ${RECOMPOSE_REFS_MAX} ids`);
    for (const id of parsed.ids) {
      if (typeof id !== 'string' || !ENTITY_ID_RE.test(id)) throw new Error(`bad id ${String(id)}`);
    }
    return parsed.ids as string[];
  }

  /**
   * The modules a site learned, fetched from the PUBLIC code store at the formula's address — a
   * site can only ever ask for code the project's catalog already serves; an id with no artifact
   * is forgotten. Named by the set of ids, not by their bytes (the epoch pins the bytes).
   */
  private async learnedModules(key: string, resolver: StoreResolver, epoch: string, catalogAt: string): Promise<{ modules: Record<string, TWorkerModule>; key: string; ids: string[] } | null> {
    const known = this.learned.get(key);
    if (!known || known.size === 0) return null;
    const ids = [...known].sort();
    const catalog = this.siteTileDescriptors.get(catalogAt)?.snap.catalog ?? {};
    const codes = await Promise.all(ids.map(async (id) => {
      const { integrity, provider } = catalog[id] ?? {};
      const located = resolver.locate({ store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) });
      return located ? this.artifact(located, epoch) : null;
    }));
    const modules: Record<string, TWorkerModule> = {};
    const kept: string[] = [];
    ids.forEach((id, i) => {
      const code = codes[i];
      if (code === null) {
        known.delete(id);
        return;
      }
      modules[`${id}.js`] = code;
      kept.push(id);
    });
    return kept.length ? { modules, key: closureHash(kept), ids: kept } : null;
  }

  // the recompose payload is the same tar container, just in the opposite direction: manifest + modules
  private parseRecompose(bytes: Uint8Array): Record<string, TWorkerModule> {
    if (bytes.length > RECOMPOSE_MAX_BYTES) throw new Error(`payload ${bytes.length} bytes > ${RECOMPOSE_MAX_BYTES}`);
    const entries = new Map(parseTar(bytes).map((e: { name: string; data: Uint8Array }) => [e.name, e.data]));
    const rawManifest = entries.get(RECOMPOSE_MANIFEST_ENTRY);
    if (!rawManifest) throw new Error(`no ${RECOMPOSE_MANIFEST_ENTRY}`);
    const manifest = JSON.parse(new TextDecoder().decode(rawManifest)) as {
      modules?: { entry?: unknown; name?: unknown; type?: unknown }[];
    };
    const extra: Record<string, TWorkerModule> = {};
    for (const m of manifest.modules ?? []) {
      if (typeof m.name !== 'string' || !SAFE_NAME_RE.test(m.name)) throw new Error(`bad module name ${String(m.name)}`);
      if (m.name === 'index.js' || m.name === ISOLATE_ENTRY_MODULE) throw new Error(`reserved name ${m.name}`);
      if (typeof m.entry !== 'string') throw new Error(`bad entry for ${m.name}`);
      const data = entries.get(m.entry);
      if (!data) throw new Error(`entry ${m.entry} not in payload`);
      if (m.type === 'wasm') {
        extra[m.name] = { wasm: data.slice().buffer };
      } else if (m.type === 'esModule') {
        extra[m.name] = new TextDecoder().decode(data);
      } else {
        throw new Error(`bad module type ${String(m.type)} for ${m.name}`);
      }
    }
    return extra;
  }

  /**
   * The freshness epoch is the PROVIDER'S GENERATION, not the page collection version.
   *
   * Previously this probed the dev server's `pages-version` counter: publishing a page declared
   * artifacts stale, and an artifact rebuild invalidated all page isolates. Now the signal is
   * taken from where it actually lives — the provider's two catalogs, each via a conditional ETag
   * request:
   * - the private aggregate (`modules.json` of private code): server and ssr descriptors;
   * - the public catalog (`modules.json` of public code): the entities and their integrities a
   *   page ships in its envelope. A browser-only module (an editor panel, a client block) is
   *   absent from the private aggregate, so a deploy that changes only it would leave the
   *   private ETag as it was — and a cached isolate or page would keep pinning the old bytes.
   * No ETag at all (the provider does not serve one) — the old fallback: a TTL bucket.
   */
  private async tileGenerationFor(manager: StoreConnectors, sources: readonly string[]): Promise<string> {
    const now = Date.now();
    if (this.epochTtlMs > 0 && this.lastEpoch && now - this.lastEpoch.at < this.epochTtlMs) return this.lastEpoch.epoch;
    const epoch = await this.askTileGeneration(manager, sources);
    this.lastEpoch = { at: now, epoch };
    return epoch;
  }

  /** the code's epoch: the ETags of every source's catalogs (ADR-0070) — a release into any of them is a new one */
  private async askTileGeneration(manager: StoreConnectors, sources: readonly string[]): Promise<string> {
    const tags = await Promise.all(sources.flatMap((source) => [
      this.descriptorTag(manager, source, 'private-code'),
      this.descriptorTag(manager, source, 'public-code'),
    ]));
    if (tags.every((tag) => !tag)) return `t${Math.floor(Date.now() / 30_000)}`;
    return tags.map((tag) => tag ?? '').join('+');
  }

  private async descriptorTag(manager: StoreConnectors, source: string, store: 'private-code' | 'public-code'): Promise<string | null> {
    const handle = manager.pickIn(source, store, 'conditionalGet');
    if (!handle) return null;
    // keyed by where the catalog lies: two sources (or two sites' hosts) never share a tag
    const at = handle.urlFor('modules.json');
    const known = this.descriptorTags.get(at) ?? null;
    try {
      const res = await handle.conditionalGet('modules.json', known);
      if (res.status === 304 && known) return known;
      const tag = res.ok ? res.headers.get('ETag') : null;
      await res.body?.cancel();
      if (tag) this.descriptorTags.set(at, tag);
      return tag;
    } catch {
      return null; // provider unreachable — the caller falls back to the TTL bucket
    }
  }

  private async runLine(
    iso: ILineInstruction,
    request: Request,
    resolver: StoreResolver,
    selector: string,
    epoch: string,
    registry: readonly IStoreConnector[],
    grants: IGrants,
    extraModules: Record<string, TWorkerModule> | null = null,
    timing: ServerTiming | null = null,
    // a name for the extra modules when they are KNOWN by their ids (what a site learned): the
    // isolate is named by it instead of a hash of the bytes
    extraKey: string | null = null,
  ): Promise<Response> {
    if (Object.prototype.hasOwnProperty.call(iso.modules, 'index.js') || Object.prototype.hasOwnProperty.call(iso.sources ?? {}, 'index.js')) {
      return text(502, 'mosetta factory gate: "index.js" is reserved for the glue');
    }
    // modules reported by recomposition override neither the glue nor the instruction's explicit
    // names; composition identity includes their hash — same config → warm isolate
    let suffix = '';
    if (extraModules && extraKey !== null) {
      suffix = `+rl:${extraKey}`;
    } else if (extraModules) {
      const te = new TextEncoder();
      const parts: Uint8Array[] = [];
      for (const [name, mod] of Object.entries(extraModules).sort(([a], [b]) => a.localeCompare(b))) {
        parts.push(te.encode(`${name}\0`), typeof mod === 'string' ? te.encode(mod) : new Uint8Array(mod.wasm));
      }
      const total = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
      let offset = 0;
      for (const x of parts) {
        total.set(x, offset);
        offset += x.length;
      }
      const digest = await crypto.subtle.digest('SHA-256', total.slice().buffer);
      suffix = `+rc:${toBase64(new Uint8Array(digest)).slice(0, 16)}`;
    }
    // named by the code (epoch), the instruction and what it learned — not by the content: a
    // publish reaches a site as the generation its requests carry, the isolate lives on
    const name = `iso:${this.scope}|${selector}:${epoch}:${iso.cacheId}${suffix}${grants.actionsKey !== null ? `+g:${grants.actionsKey}` : ''}`;
    const withExtra = (modules: Record<string, TWorkerModule>) => {
      for (const [extra, mod] of Object.entries(extraModules ?? {})) {
        if (modules[extra] === undefined) modules[extra] = mod;
      }
      return modules;
    };
    let ready: Record<string, TWorkerModule> | null = null;
    if (!this.composed.has(name)) {
      // a first composition: its failures are answered as such (a missing artifact, a mismatch).
      // One under way in another request: wait for it to land, within a bound
      const compose = async (): Promise<Record<string, TWorkerModule> | Response | null> => {
        const since = this.composing.get(name);
        if (since !== undefined) {
          while (this.composing.get(name) === since && Date.now() - since < COMPOSE_WAIT_MS) await new Promise((r) => setTimeout(r, 25));
          if (this.composed.has(name)) return null; // landed: the loader holds the isolate
        }
        const mine = Date.now();
        this.composing.set(name, mine);
        try {
          const result = await this.compose(iso, resolver, epoch);
          // known as composed BEFORE the mark goes: a waiter that wakes finds it landed
          if (!(result instanceof Response)) {
            this.composed.add(name);
            if (this.composed.size > ARTIFACT_LRU) this.composed.delete(this.composed.values().next().value!);
          }
          return result;
        } finally {
          if (this.composing.get(name) === mine) this.composing.delete(name);
        }
      };
      const composed = await (timing ? timing.measure('compose', compose) : compose());
      if (composed instanceof Response) return composed;
      if (composed) ready = withExtra(composed);
    }
    // a warm isolate's code is not fetched again: the loader holds it. Should it have dropped it,
    // it asks this factory, which composes as above — a failure then surfaces as the isolate's
    const modules = async (): Promise<Record<string, TWorkerModule>> => {
      if (ready) return ready;
      const composed = await this.compose(iso, resolver, epoch);
      if (composed instanceof Response) throw new Error(`composition failed (${composed.status})`);
      return withExtra(composed);
    };
    const site = isSiteIsolate(iso);
    const isolate = this.loader!.get(name, async () => {
      const composedModules = await modules();
      return {
        compatibilityDate: COMPAT_DATE,
        compatibilityFlags: COMPAT_FLAGS,
        mainModule: 'index.js',
        modules: composedModules,
        env: {
          ...grantedEnv(iso, registry, grants.store, grants.actions),
          ...secretsEnv(iso, grants.secrets),
          // a site knows its own map (what a page lacks is asked for by reference) and its engine
          // (a page of another root's facet is handed over)
          ...(site ? {
            [COMPOSED_ENV]: Object.keys(composedModules)
              .filter((n) => n.endsWith('.js') && n !== 'index.js' && n !== ISOLATE_ENTRY_MODULE && !Object.prototype.hasOwnProperty.call(iso.sources ?? {}, n))
              .map((n) => n.slice(0, -'.js'.length)),
            [SITE_ENGINE_ENV]: engineOf(iso.cacheId),
          } : {}),
        },
      };
    });
    try {
      // the ORIGINAL request — with its body — goes to the target; the response streams through
      const run = () => isolate.getEntrypoint().fetch(request);
      return await (timing ? timing.measure('render', run) : run());
    } catch (e) {
      // e.g. the isolate failed to START (broken artifact) — "can't serve", never a runner crash
      return text(502, `mosetta factory gate: line ${iso.cacheId} failed (${msg(e)})`);
    }
  }

  /**
   * The instruction's modules with the glue, fetched AT ONCE — every module's code and its descriptor
   * in parallel (an SSR closure names dozens): the delivery integrity check, then the set's assets.
   * A failure is the answer for the request — the first one in the instruction's order.
   */
  private async compose(iso: ILineInstruction, resolver: StoreResolver, epoch: string): Promise<Record<string, TWorkerModule> | Response> {
    const fetched = await Promise.all(Object.entries(iso.modules).map(async ([name, ref]) => {
      const located = resolver.locate(ref);
      if (!located) return { name, ref, located: false as const, code: null, described: null };
      const [code, described] = await Promise.all([this.artifact(located, epoch), this.describe(ref, resolver, epoch)]);
      return { name, ref, located: true as const, code, described };
    }));
    // the runner's own modules first (the catalog): a fetched one of the same name wins
    const modules: Record<string, TWorkerModule> = { ...(iso.sources ?? {}), 'index.js': UNIVERSAL_GLUE_SOURCE };
    const site = isSiteIsolate(iso);
    for (const { name, ref, located, code, described } of fetched) {
      if (!located) return text(502, `mosetta factory gate: unresolvable store ref for "${name}"`);
      if (code === null && site && name !== ISOLATE_ENTRY_MODULE) {
        // a block of the site's set that cannot be had (gone from the store, not what the catalog
        // names): the set goes on without it — the pages that use it degrade, the site stands
        console.warn(`[mosetta factory gate] ${iso.cacheId}: ${ref.path} left out of the set (missing or not what its tile descriptor names)`);
        continue;
      }
      if (code === null) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name, store: ref.store, path: ref.path });
      modules[name] = code;
      // private catalog: the descriptor next to the monolith — delivery integrity check
      // plus the set's assets (wasm as declared modules)
      if (described) {
        if (described.integrity && (await sriOf(code)) !== described.integrity) {
          return errorJson(502, { code: 'INTEGRITY_MISMATCH', name, id: described.id });
        }
        const missing = await this.composeAssets(modules, described, resolver, epoch, ref.provider);
        if (missing) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name: missing, store: ref.store });
      }
    }
    return modules;
  }

  // Descriptor for a formula-shaped ref modules/<id>/<id>.js (co-located json). A missing
  // descriptor is not an error: a provider without a catalog composes as before, unchecked.
  private async describe(ref: IArtifactRef, resolver: StoreResolver, epoch: string): Promise<IPrivateDescriptor | null> {
    if (ref.store !== 'provider-private') return null;
    try {
      const m = MODULE_PATH_RE.exec(ref.path);
      if (m) {
        const located = resolver.locate({ store: 'provider-private', path: `modules/${m[1]}/${m[1]}.json`, ...(ref.provider ? { provider: ref.provider } : {}) });
        const raw = located ? await this.artifact(located, epoch) : null;
        return raw === null ? null : asDescriptor(JSON.parse(raw));
      }
    } catch { /* catalog broken/unreadable — compose without it, like a provider with no catalog */ }
    return null;
  }

  // Descriptor assets → set modules. The only executable form is { wasm } (compiling wasm at
  // runtime is forbidden); source maps and other assets do not travel into the isolate's set.
  // Returns the name of an unreachable asset, or null.
  private async composeAssets(
    modules: Record<string, TWorkerModule>,
    described: IPrivateDescriptor,
    resolver: StoreResolver,
    epoch: string,
    // the code source the module was read from: its assets are beside it
    provider?: string,
  ): Promise<string | null> {
    for (const asset of described.assets ?? []) {
      if (!asset.endsWith('.wasm')) continue;
      if (modules[asset] !== undefined) continue; // an explicit instruction name wins
      const located = resolver.locate({ store: 'provider-private', path: `modules/${described.id}/${asset}`, ...(provider ? { provider } : {}) });
      const bytes = located ? await this.artifactBytes(located, epoch) : null;
      if (!bytes) return `${described.id}/${asset}`;
      modules[asset] = { wasm: bytes };
    }
    return null;
  }

  // binary artifacts (wasm engines — megabytes): a tiny dedicated cache so neighboring
  // compositions of the same epoch do not re-download them
  private async artifactBytes(located: ILocated, epoch: string): Promise<ArrayBuffer | null> {
    const key = `${epoch}|${located.url}`;
    const hit = this.binaries.get(key);
    if (hit !== undefined) return hit;
    const res = await located.read();
    if (!res.ok) return null;
    const bytes = await res.arrayBuffer();
    this.binaries.set(key, bytes);
    if (this.binaries.size > 8) this.binaries.delete(this.binaries.keys().next().value!);
    return bytes;
  }

  /**
   * An artifact's text — from this runner's memory, the edge, or the store. With an integrity, the
   * bytes from the store are checked BEFORE anything is kept: what does not hash to it is not the
   * artifact (null), whatever cached copy answered. A store that fails is null too, never a throw.
   */
  private async artifact(located: ILocated, epoch: string): Promise<string | null> {
    try {
      return await this.artifactOrThrow(located, epoch);
    } catch (e) {
      console.warn(`[mosetta factory gate] ${located.url} unreadable: ${msg(e)}`);
      return null;
    }
  }

  private async artifactOrThrow(located: ILocated, epoch: string): Promise<string | null> {
    const key = `${epoch}|${located.url}`;
    const hit = this.artifacts.get(key);
    if (hit !== undefined) {
      // refresh LRU position
      this.artifacts.delete(key);
      this.artifacts.set(key, hit);
      return hit;
    }
    // the edge cache next: an artifact is immutable within its epoch, and a cold instance of the
    // Worker finds there what a neighbour fetched
    const edgeKey = this.mosaicCache ? new Request(`https://artifacts.mosetta.invalid/?key=${encodeURIComponent(`${this.scope}|${key}`)}`) : null;
    const kept = edgeKey ? await this.mosaicCache!.match(edgeKey).catch(() => undefined) : undefined;
    let code: string;
    if (kept) {
      code = await kept.text();
    } else {
      const res = await located.read();
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      code = await res.text();
      if (located.integrity && (await sriOf(code)) !== located.integrity) {
        console.warn(`[mosetta factory gate] ${located.url}: the bytes are not what the tile descriptor names (${located.integrity})`);
        return null;
      }
      // awaited: a put left running after the answer may be cut off with it
      if (edgeKey) await this.mosaicCache!.put(edgeKey, new Response(code, { headers: { 'cache-control': ARTIFACT_STORE_CONTROL } })).catch(() => undefined);
    }
    this.artifacts.set(key, code);
    if (this.artifacts.size > ARTIFACT_LRU) this.artifacts.delete(this.artifacts.keys().next().value!);
    return code;
  }
}
