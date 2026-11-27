import type { ICallerFetch } from '@mosetta/server-action/core';
// What the factory gate's parts share: the constants, the headers it speaks, small helpers and the
// store resolver. Moved out of FactoryGate.ts as it is — the parts of the gate import it.
import { CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSE_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import { SITE_PREFIX, SITE_PREVIEW_PREFIX } from '../siteComposition';
import type { IFactoryTileDescriptor } from '../siteComposition';

// the header a host names a project's disconnected distributions in (ADR-0059) — read per request
export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';
import { graphOf } from '../scriptEntries';
import { versionedUrl } from '@mosetta/runtime/resolver';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, DESCRIBE_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, IDENTITY_COOKIE_PREFIX, DEV_SESSION_COOKIE, SERVICE_CALL_HEADER, SESSION_COOKIE } from '@mosetta/server-action/core';
import { PREVIEW_OVERRIDE_HEADER } from '../previewOverride';
import { actionGrantIndexOf, effectiveMode, PRIMARY_TILE_HOST, StoreConnectors, registryIndexOf } from '@mosetta/stores';
import type { ICapabilityGrant, IStoreConnector, StoreIntent, TCapabilityGrant } from '@mosetta/stores';
import type { ILineInstruction, IArtifactRef, IRouterStores } from '@mosetta/router/core';

/** a short word for an icon's address — what a cache key carries of it */
export const iconTagOf = (icon: string): string => {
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

export const COMPAT_DATE = '2024-11-01';
// isolates are composed with nodejs_compat: the build monolith (@mosetta/build inside an
// isolate) uses node:path/node:crypto deliberately NOT behind a port — workerd provides them.
// workerd's node:fs (a virtual /bundle, nothing from the host) and node:os hide behind flags of
// their own at this date — the npm ecosystem imports both at the top level (graceful-fs; the AI SDK's
// gateway through @vercel/oidc), and one such import fails the whole module
// enable_request_signal: an isolate's request signal aborts when its caller goes away — a streaming
// action stops working for a reader who left
export const COMPAT_FLAGS = ['nodejs_compat', 'enable_nodejs_fs_module', 'enable_nodejs_os_module', 'enable_request_signal'];

export const PROVIDER_HEADER = 'x-mosetta-provider';
// sized for SSR closures (a site's instruction names dozens of siblings; entries are shared across
// pages through the same URLs) — still a bound, not a duty change
export const ARTIFACT_LRU = 256;
// recomposition: cap on the total size of reported modules — untrusted input must not
// inflate the composition without bound
export const RECOMPOSE_MAX_BYTES = 32 * 1024 * 1024;
// a recomposition by reference is a short list of ids
export const RECOMPOSE_REFS_MAX_BYTES = 64 * 1024;
// how long a request waits for another's composition of the same isolate before composing itself
export const COMPOSE_WAIT_MS = 15_000;

/**
 * An isolate's answer TO THE RUNNER, read no further than `max` bytes: the size is checked while
 * reading, not after — module code must not make the platform's shared Worker buffer without bound.
 */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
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
export const isSiteIsolate = (iso: ILineInstruction): boolean => iso.cacheId.startsWith(SITE_PREFIX) || iso.cacheId.startsWith(SITE_PREVIEW_PREFIX);
/** the LIVE site: kept at the edge, granted the published content only */
export const isLiveSite = (iso: ILineInstruction): boolean => iso.cacheId.startsWith(SITE_PREFIX);
/** the engine a site isolate is composed with: `site:<engine>:<set>` */
export const engineOf = (cacheId: string): string => cacheId.split(':')[1] ?? '';
/** a site's identity across its sets: `site:<engine>` — what it learned is kept under it */
export const siteOf = (cacheId: string): string => cacheId.split(':').slice(0, 2).join(':');
/** a catalog entity id a site may ask for: the formula's characters, no path */
export const ENTITY_ID_RE = /^_ns_[A-Za-z0-9_.-]{1,200}$/;
/** an engine a site may hand a page over to: an ssr facet's id */
export const isEngineId = (id: string): boolean => ENTITY_ID_RE.test(id) && id.includes('_t_ssr_');
/** at most this many ids in one recomposition by reference */
export const RECOMPOSE_REFS_MAX = 256;
// what is kept at the edge for a live page — its render — is keyed by every version it
// depends on, so nothing is ever purged; ten minutes is the safety net for a write that bypassed
// the content's generation marker (a hand edit of the store). The client copy keeps its own headers
export const CACHE_STORE_CONTROL = 'public, max-age=600';
/**
 * The word a hand-over leaves at the edge, under the key of the site that handed the address
 * over: "this address is of engine X". Never an answer for a reader — the runner reads it and
 * goes to that engine's site; it lives as long as a render would (the same key, the same bound).
 */
export function handOverRecord(engine: string): Response {
  return new Response(engine, { headers: { [SITE_ENGINE_HEADER]: engine, 'Cache-Control': CACHE_STORE_CONTROL } });
}
// module code is immutable within the code's generation (its key): it may live long
export const ARTIFACT_STORE_CONTROL = 'public, max-age=31536000';
// the stored render's own Cache-Control, as the render chose it for the reader — the stored copy
// carries the edge's instead, and must not hand that to a browser
export const RENDER_CONTROL_HEADER = 'x-mosetta-render-cache-control';

/**
 * A render kept at the edge, as a reader gets it: with the Cache-Control the render chose (none,
 * for a live page — the reader asks again next time), never the edge's own, and without the
 * cache's `age` and `last-modified`, from which a browser would guess a freshness of its own.
 */
export function asServed(kept: Response): Response {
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
export interface IPrivateDescriptor {
  readonly id: string;
  readonly integrity?: string;
  readonly assets?: readonly string[];
}

export const MODULE_PATH_RE = /^modules\/([A-Za-z0-9_.-]+)\/\1\.js$/;
export const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

export const asDescriptor = (v: unknown): IPrivateDescriptor | null => {
  const d = v as { id?: unknown; integrity?: unknown; assets?: unknown };
  if (typeof d?.id !== 'string' || !SAFE_NAME_RE.test(d.id)) return null;
  if (d.integrity !== undefined && typeof d.integrity !== 'string') return null;
  const assets = d.assets === undefined ? [] : d.assets;
  if (!Array.isArray(assets) || assets.some((a) => typeof a !== 'string' || !SAFE_NAME_RE.test(a))) return null;
  return { id: d.id, integrity: d.integrity, assets: assets as string[] };
};

// btoa over megabytes via spread blows the stack — convert in chunks
export const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
};
export const sriOf = async (code: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return `sha256-${toBase64(new Uint8Array(digest))}`;
};

export const withSlash = (u: string): string => (u.endsWith('/') ? u : `${u}/`);
export const text = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export const errorJson = (status: number, error: Record<string, unknown>) => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
export const msg = (e: unknown) => String((e as Error)?.message ?? e);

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
export interface ILocated {
  readonly asset?: Omit<import('../storeBoundary').IMaterializedStoreAsset, 'integrity'>;
  readonly url: string;
  read(): Promise<Response>;
  /** what the bytes must hash to (the catalog's integrity), when known */
  readonly integrity?: string;
}

export class StoreResolver {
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
      const asset = { providerKey: source, store, key: ref.path, sourceUrl: handle.urlFor(ref.path) };
      const integrity = ref.integrity ? { integrity: ref.integrity } : {};
      // a web store (a CDN) is read at the address the BROWSER reads — content-addressed by the
      // integrity (`?v=`), so no cached copy of another build under the same path answers
      if (ref.integrity && handle.provider.connector.transport === 'web') {
        const url = versionedUrl(handle.urlFor(ref.path), ref.integrity);
        return { url, asset, read: () => this.fetchImpl(url), ...integrity };
      }
      return { url: handle.urlFor(ref.path), asset, read: () => handle.get(ref.path), ...integrity };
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


function boundaryCookie(name: string): boolean {
  return name.startsWith('mosetta-preview.') || name === 'mosetta-look' || name === SESSION_COOKIE || name === DEV_SESSION_COOKIE || name.startsWith(IDENTITY_COOKIE_PREFIX);
}

/** Internal SSR -> FactoryGate headers naming the matched page route and page ID; stripped in outward(). */
export const MATCHED_ROUTE_HEADER = 'x-mosetta-matched-route';
export const MATCHED_PAGE_HEADER = 'x-mosetta-matched-page';

/**
 * An isolate's answer as it leaves the runner: only the trust boundary may set identity cookies.
 * This includes the host-only cookie namespace used by server-side browser sessions.
 */
export function outward(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  const ours = (line: string): boolean => boundaryCookie(line.split(';', 1)[0].split('=', 1)[0].trim());
  const foreign = cookies.some(ours);
  const hasInternal = response.headers.has(DEGRADED_HEADER)
    || response.headers.has(MATCHED_ROUTE_HEADER)
    || response.headers.has(MATCHED_PAGE_HEADER);
  // the site's word to the runner that a render is degraded is not the reader's business
  if (!foreign && !hasInternal) return response;
  const headers = new Headers(response.headers);
  headers.delete(DEGRADED_HEADER);
  headers.delete(MATCHED_ROUTE_HEADER);
  headers.delete(MATCHED_PAGE_HEADER);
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
export function inwardHeaders(from: Headers): Headers {
  const headers = new Headers(from);
  for (const own of [RECOMPOSED_HEADER, SITE_ENGINE_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSE_HEADER, CONTENT_GENERATION_HEADER, BLOCK_HEADER, BLOCK_GIVEN_HEADER, SERVICE_CALL_HEADER, DRAFT_ACCESS_HEADER, PREVIEW_OVERRIDE_HEADER, ENDPOINT_HEADER, DESCRIBE_HEADER, MATCHED_ROUTE_HEADER, MATCHED_PAGE_HEADER]) headers.delete(own);
  const kept = (from.get('cookie') ?? '').split(';').map((part) => part.trim())
    .filter((part) => part && !boundaryCookie(part.split('=', 1)[0].trim()));
  if (kept.length) headers.set('cookie', kept.join('; '));
  else headers.delete('cookie');
  return headers;
}

/** the most the calling block may weigh as a header — settings are a block's words, not its media */
export const BLOCK_WORD_MAX = 48 * 1024;

/** a version tag as Server-Timing shows it: quotes and weak marks off, short */
export const shortTag = (tag: string): string => tag.replace(/W\/|"/g, '').split('+').map((part) => part.slice(0, 10)).join('+');

/**
 * What a target isolate may do with the stores its instruction names: a server action writes (where
 * the store allows it), everything else — an SSR render, a preview — reads.
 */
export const modeOfIsolate = (iso: ILineInstruction): StoreIntent => (iso.cacheId.startsWith('sa:') ? 'read-write' : 'read');

/**
 * The target isolate's env: the instruction's data, plus a stub for every capability it names. The
 * runner names providers as data (`PROVIDERS` of an action, `CONTENT_PROVIDER` of a site);
 * those name capabilities by registry position (`STORE_<i>`), and the RUNNER decides what each is
 * worth — the provider from its own registry, the mode by the kind of isolate. The data cannot
 * raise a grant: it names a store, it does not say what the stub may do.
 */
export function grantedEnv(iso: ILineInstruction, registry: readonly IStoreConnector[], grant: TCapabilityGrant, actionGrants: readonly IStoreConnector[] = []): Record<string, unknown> {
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

/**
 * The host's grant of the project's DATABASE to a server action's isolate (ADR-0087): an RPC stub
 * fixed to the project's own database, speaking `query` and `batch`. Server actions only, as the
 * secrets — a page's render is anybody's.
 */
export type TDatabaseGrant = () => unknown;

/** A store's view follows the trusted isolate kind, independently of its configured write mode. */
export type TStoreView = 'action' | 'public' | 'preview';
/** The effective inward request, after public rendering has discarded authenticated identity. */
export type TRequestStoreGrant = ((grant: ICapabilityGrant, request: Request, view: TStoreView, assets?: readonly import('../storeBoundary').IMaterializedStoreAsset[]) => unknown) & { readonly viewKey?: string | null };

/** what the host grants isolates: its stores (every isolate, by kind), its secrets and its database (server actions only) */
export interface IGrants {
  readonly viewKey?: string | null;
  readonly store: TRequestStoreGrant;
  readonly secrets: TSecretsGrant | null;
  readonly database: TDatabaseGrant | null;
  /** what actions are granted for this request — the host's own list when it names none */
  readonly actions: readonly IStoreConnector[];
  /** set when the host named this request's own: an isolate holding them is named by them */
  readonly actionsKey: string | null;
  /** a server action's way out (a Fetcher): its own site back through the host, the rest to the network */
  readonly outbound: unknown;
  /** Private caller authority is fresh for every invocation, unlike the static network route. */
  readonly callerOutbound: ICallerFetch | null;
  /** Root source-qualified ports are fresh invocation bindings, never cached module data. */
  readonly personal?: ICallerFetch | null;
  readonly platform?: ICallerFetch | null;
  readonly code?: ICallerFetch | null;
}

export const SERVER_MODULE_ID_RE = /^_ns_(.+?)_t_server_n_([A-Za-z0-9]+)_v_[A-Za-z0-9_]+$/;

/** the secrets capability of a server action's isolate — none for any other isolate, or without a grant */
export function secretsEnv(iso: ILineInstruction, secrets: TSecretsGrant | null): Record<string, unknown> {
  if (!secrets || !iso.cacheId.startsWith('sa:')) return {};
  const module = SERVER_MODULE_ID_RE.exec(iso.cacheId.slice('sa:'.length));
  return module ? { SECRETS: secrets({ namespace: module[1], name: module[2] }) } : {};
}

/** the database capability of a server action's isolate — none for any other isolate, or without a grant */
export function databaseEnv(iso: ILineInstruction, database: TDatabaseGrant | null): Record<string, unknown> {
  return database && iso.cacheId.startsWith('sa:') ? { DATABASE: database() } : {};
}

/** the site with no catalog read yet: nothing composed, nothing linked */
export const EMPTY_FTD: IFactoryTileDescriptor = { entities: [], catalog: {}, graph: graphOf({}) };
