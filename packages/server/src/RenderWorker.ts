import {
  COMPOSED_ENV,
  CONTENT_GENERATION_ENV,
  ISOLATE_ENTRY_MODULE,
  parseWireVerdict,
  RECOMPOSE_HEADER,
  RECOMPOSE_MANIFEST_ENTRY,
  RECOMPOSE_REFS_HEADER,
  RECOMPOSED_HEADER,
  storesFromSingleOrigin,
  UNIVERSAL_GLUE_SOURCE,
} from '@mosetta/router/core';
import { artifactPath, closureHash } from './router/closure';
import { parseTar } from '@mosetta/tar';
import { SESSION_COOKIE } from '@mosetta/server-action/core';
import {
  capabilityView,
  effectiveMode,
  parseProviders,
  ProviderManager,
  providersFromSingleOrigin,
  publicBaseOf,
  registryIndexOf,
  StoreCapabilityCore,
} from '@mosetta/provider';
import type { IProvider, ProviderIntent, TCapabilityGrant } from '@mosetta/provider';
import type { IIsolateInstruction, IModuleRef, IRouterStores } from '@mosetta/router/core';
import type { IRenderEnv, IResponseCache, IWorkerLoader, TWorkerModule } from './types';
import { ServerTiming, withServerTiming } from './serverTiming';
import { withBoundedBrowserCaching } from './browserCaching';
import { GENERATION_PATH } from '@mosetta/content/paths';

// THE THIN RUNNER: a dumb fetch-compose-run shell with a FROZEN list of duties —
// socket (ping), mapping the request to the app's stores, fetching+caching artifacts,
// composing isolates with the embedded UNIVERSAL GLUE, and answering "can't serve". Routing is
// NOT its knowledge: every request goes to the app's ROUTER MODULE (an isolate), whose JSON
// verdict is validated and executed here. New routing aspects never land in this file — they are
// distribution code (strategies).

const COMPAT_DATE = '2024-11-01';
// isolates are composed with nodejs_compat: the build monolith (@mosetta/build inside an
// isolate) uses node:path/node:crypto deliberately NOT behind a port — workerd provides them.
// workerd's node:fs (a virtual /bundle, nothing from the host) hides behind a separate flag —
// the CJS ecosystem (graceful-fs etc.) imports it at the top level
const COMPAT_FLAGS = ['nodejs_compat', 'enable_nodejs_fs_module'];
const PROVIDER_HEADER = 'x-mosetta-provider';
// sized for SSR closures (a page's verdict names dozens of siblings; entries are shared across
// pages through the same URLs) — still a bound, not a duty change
const ARTIFACT_LRU = 256;
// recomposition: cap on the total size of reported modules — untrusted input must not
// inflate the composition without bound
const RECOMPOSE_MAX_BYTES = 32 * 1024 * 1024;
// Only a LIVE page render is cacheable: the shell strategy names it `shell:<page>:<rev>` and a
// revision is immutable by construction. Previews (`shell:preview`) and everything else
// (actions, foreign cacheIds) pass through untouched.
// …optionally followed by the layouts the render used, each with its revision (`+blog@3`), and by
// a digest of what its article lists were given (`~l1x2y3z`)
export const CACHEABLE_ID_RE = /^(shell:[A-Za-z0-9_.-]+:\d+(\+[A-Za-z0-9_.-]+@\d+)*(~l[a-z0-9]+)?|site:[A-Za-z0-9_.-]+:[a-z0-9]+)$/;

/** the SITE isolate of a project (ADR-0052): every live page, one isolate per engine and set */
const isSiteIsolate = (iso: IIsolateInstruction): boolean => iso.cacheId.startsWith('site:');
/** a site's identity across its sets: `site:<engine>` — what it learned is kept under it */
const siteOf = (cacheId: string): string => cacheId.split(':').slice(0, 2).join(':');
/** a catalog entity id a site may ask for: the formula's characters, no path */
const ENTITY_ID_RE = /^_ns_[A-Za-z0-9_.-]{1,200}$/;
/** at most this many ids in one recomposition by reference */
const RECOMPOSE_REFS_MAX = 256;
const CACHE_KEY_PARAM = '__mosetta_rev';
// what is kept at the edge for a live page — its render, its verdict — is keyed by every version it
// depends on, so nothing is ever purged; ten minutes is the safety net for a write that bypassed
// the content's generation marker (a hand edit of the store). The client copy keeps its own headers
const CACHE_STORE_CONTROL = 'public, max-age=600';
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

// Private catalog descriptor: lives next to the monolith at the formula path; for the router's
// well-known alias it is the private/modules.json aggregate entry with a wellKnown pointer.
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
/**
 * The module the page's document rides in — reserved, like the glue's `index.js`. An ES module
 * (`export default {…}`): the loader's map takes module source, a JSON module it does not take.
 */
const PAGE_MODULE = 'page.js';

const errorJson = (status: number, error: Record<string, unknown>) => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const msg = (e: unknown) => String((e as Error)?.message ?? e);

// Resolves store-qualified refs against the app's registry — a verdict can only SELECT
// from registered stores, never name a URL. Credentials NEVER travel in requests: they live in
// the runner's registry (the PROVIDER LIST — dev: providersFromSingleOrigin, no keys;
// prod: explicit entries with S3 credentials) and never enter any isolate — an isolate reaches a
// store through a CAPABILITY the runner grants (an RPC stub, `@mosetta/provider` capability.ts).
//
// Verdict store names remain the isolates' contract: `provider-*` map to the registry's code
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
}

class StoreResolver {
  constructor(
    private readonly manager: ProviderManager,
    private readonly stores: IRouterStores,
    private readonly fetchImpl: typeof fetch,
  ) {}

  locate(ref: IModuleRef): ILocated | null {
    // a provider's identity is its publicBase (the model carries no origin concept); v1 registry
    // holds the single selected origin — a foreign identity resolves to nothing
    const provider = ref.provider
      ? this.stores.providers.find((p) => p.publicBase === ref.provider)
      : this.stores.providers[0];
    const viaHandle = (store: 'public-code' | 'private-code'): ILocated | null => {
      const handle = provider ? this.manager.pick(store, 'get') : null;
      return handle ? { url: handle.urlFor(ref.path), read: () => handle.get(ref.path) } : null;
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

interface ICachedRouter { epoch: string; isolateName: string; code: string }

/**
 * The headers an isolate sees: the request's, WITHOUT the platform's session cookie. That cookie
 * is a key — code that runs in an isolate (a router, a render, a module's server action) could
 * carry it off and act as the visitor anywhere it is good; who the caller is arrives verified in
 * the identity header the trust boundary sets. The project's own cookies pass: they are its
 * business.
 */
function inwardHeaders(from: Headers): Headers {
  const headers = new Headers(from);
  const kept = (from.get('cookie') ?? '').split(';').map((part) => part.trim())
    .filter((part) => part && part.split('=', 1)[0].trim() !== SESSION_COOKIE);
  if (kept.length) headers.set('cookie', kept.join('; '));
  else headers.delete('cookie');
  return headers;
}

/**
 * An isolate's answer as it leaves the runner: without any Set-Cookie of the platform's session
 * cookie — only the trust boundary mints, clears or replaces it. Under a shared parent domain a
 * project could otherwise overwrite the platform's session, or toss one onto its neighbours.
 */
function outward(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  const ours = (line: string): boolean => line.split(';', 1)[0].split('=', 1)[0].trim() === SESSION_COOKIE;
  if (!cookies.some(ours)) return response;
  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  for (const line of cookies) if (!ours(line)) headers.append('set-cookie', line);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

type TWireVerdict = ReturnType<typeof parseWireVerdict>;

/** a version tag as Server-Timing shows it: quotes and weak marks off, short */
const shortTag = (tag: string): string => tag.replace(/W\/|"/g, '').split('+').map((part) => part.slice(0, 10)).join('+');

/**
 * The verdicts that depend on nothing but the request's address and the generations of code and
 * content: a live page (its revision is in the cacheId) and a server action (its module is in the
 * path). A preview, a respond verdict (a sitemap names the request's public origin) — never kept.
 */
function keepableVerdict(verdict: TWireVerdict): boolean {
  if (!('isolate' in verdict)) return false;
  const { cacheId } = verdict.isolate;
  return CACHEABLE_ID_RE.test(cacheId) || cacheId.startsWith('sa:');
}

/**
 * What a target isolate may do with the stores its verdict names: a server action writes (where
 * the store allows it), everything else — an SSR render, a preview — reads.
 */
const modeOfIsolate = (iso: IIsolateInstruction): ProviderIntent => (iso.cacheId.startsWith('sa:') ? 'read-write' : 'read');

/**
 * The target isolate's env: the verdict's data, plus a stub for every capability it names. The
 * router passes providers on as data (`PROVIDERS` of an action, `CONTENT_PROVIDER` of a preview);
 * those name capabilities by registry position (`STORE_<i>`), and the RUNNER decides what each is
 * worth — the provider from its own registry, the mode by the kind of isolate. The router cannot
 * raise a grant: it names a store, it does not say what the stub may do.
 */
function grantedEnv(iso: IIsolateInstruction, registry: readonly IProvider[], grant: TCapabilityGrant): Record<string, unknown> {
  const data: Record<string, unknown> = { ...(iso.data ?? {}) };
  const mode = modeOfIsolate(iso);
  // the site runs every block of the project: what it reads is the PUBLISHED site, never a draft
  const published = isSiteIsolate(iso);
  const bindings: Record<string, unknown> = {};
  const bind = (entry: unknown): unknown => {
    const connector = (entry as { connector?: { transport?: unknown; binding?: unknown } } | null)?.connector;
    if (connector?.transport !== 'capability' || typeof connector.binding !== 'string') return entry;
    const index = registryIndexOf(connector.binding);
    const provider = index === null ? undefined : registry[index];
    if (!provider) return entry; // names nothing the runner holds — parses as "not granted" inside
    const granted = effectiveMode(provider, mode);
    bindings[connector.binding] ??= grant({ provider, mode: granted, ...(published ? { published: true } : {}) });
    return { ...(entry as object), intent: granted };
  };
  if (Array.isArray(data.PROVIDERS)) data.PROVIDERS = data.PROVIDERS.map(bind);
  if (data.CONTENT_PROVIDER !== undefined) data.CONTENT_PROVIDER = bind(data.CONTENT_PROVIDER);
  // the page's document does not ride in env: a dynamic worker's env is bounded (1 MiB), and a
  // long page in many languages is past it — it travels as the PAGE_MODULE beside the code, and
  // the glue hands it back to the entry as `env.PAGE` (see compose)
  const { PAGE: _page, ...rest } = data;
  void _page;
  return { ...rest, ...bindings };
}

export class RenderWorker {
  private readonly fetchImpl: typeof fetch;

  // the serviceability registry: which content buckets this runner serves. Keys for private
  // stores live HERE (config), never in requests. v1: the single configured origin, no keys (dev);
  // the platform grows this into a tenant registry.
  private readonly registry: Set<string>;

  // bounded caches: the router per app origin, artifact texts per epoch|url (LRU). Isolates
  // themselves are cached by the Worker Loader under epoch-qualified names — a provider rebuild
  // bumps the epoch, so EVERYTHING (router, monoliths, ssr) is fresh after a rebuild.
  private readonly routers = new Map<string, ICachedRouter>();

  private readonly artifacts = new Map<string, string>();

  private readonly binaries = new Map<string, ArrayBuffer>();

  // ETags of the two catalogs, per store — together the provider's generation (see epochFor)
  private readonly catalogTags = new Map<string, string>();

  // the generation as last asked, and when — reused within `epochTtlMs` (0: asked every request)
  private lastEpoch: { at: number; epoch: string } | null = null;

  // the content generation marker's ETag as last seen, per selector (see generationFor)
  private readonly generations = new Map<string, string>();

  // the isolates this runner composed, by name: a warm one is reached without fetching its code
  // again (the loader holds it; if it dropped it, the loader asks the factory, which composes)
  private readonly composed = new Set<string>();

  /**
   * What each site learned by recomposition (ADR-0052): the module ids its pages needed beyond
   * the set the router composed, by `scope|selector:epoch:site:<engine>` — every later isolate of
   * the site is born with them. A new code epoch starts from nothing (the ids are of that code).
   */
  private readonly learned = new Map<string, Set<string>>();

  constructor(
    private readonly loader: IWorkerLoader | null,
    private readonly defaultOrigin: string,
    fetchImpl?: typeof fetch,
    // explicit provider registry (with credentials, from the installation env) for the DEFAULT
    // origin; without it the registry is derived by the single-origin formula
    private readonly explicitRegistry: readonly IProvider[] | null = null,
    // the edge cache of live page renders (revision-keyed); null → every request renders
    private readonly htmlCache: IResponseCache | null = null,
    // WHOSE isolates these are: the Worker Loader caches isolates by name for the whole host, and
    // an isolate's env carries its project's store grants — two projects served by one host (the
    // platform's shared worker) must never share a name. '' for a host that serves one project.
    private readonly scope: string = '',
    // how long the provider's generation, once asked, is taken as known: two catalog requests
    // saved on every request, a deploy seen that much later. 0 — asked on every request (dev, tests)
    private readonly epochTtlMs: number = 0,
  ) {
    // bind to globalThis — workerd is strict about method-call invocation of the global fetch
    this.fetchImpl = (fetchImpl ?? fetch).bind(globalThis);
    this.registry = new Set(defaultOrigin ? [withSlash(defaultOrigin)] : []);
  }

  /** the bindings-only construction: registry from PROVIDERS (JSON text) when the install names one */
  static fromEnv(env: IRenderEnv, htmlCache: IResponseCache | null = null): RenderWorker {
    let registry: IProvider[] = [];
    if (env.PROVIDERS) {
      try {
        registry = parseProviders(JSON.parse(env.PROVIDERS));
      } catch { /* malformed env — same as no registry: the single-origin derivation applies */ }
    }
    return new RenderWorker(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', undefined, registry.length ? registry : null, htmlCache);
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
  async fetch(request: Request, _env?: IRenderEnv, grant?: TCapabilityGrant, waitUntil?: (work: Promise<unknown>) => void): Promise<Response> {
    const timing = new ServerTiming();
    const answer = outward(await this.serve(request, grant, timing, waitUntil ?? ((work) => void work)));
    // no answer may be kept by a browser longer than the bound — whatever the isolate said
    const bounded = withBoundedBrowserCaching(answer);
    if (bounded !== answer) {
      console.warn(`[mosetta runner] browser caching bounded for ${new URL(request.url).pathname}: ${answer.headers.get('cache-control') ?? answer.headers.get('expires') ?? `${answer.status} without Cache-Control`}`);
    }
    return withServerTiming(bounded, timing);
  }

  private async serve(request: Request, grant: TCapabilityGrant | undefined, timing: ServerTiming, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
    const granting: TCapabilityGrant = grant ?? ((g) => new StoreCapabilityCore(g, this.fetchImpl));
    const { pathname } = new URL(request.url);
    // socket readiness — answered by the runner itself (the router may not even be fetchable yet)
    if (pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });

    // map the request to the app's stores. The header is a SELECTOR only — the runner
    // serves exactly the buckets in its own registry (and holds their keys itself); an
    // unregistered URL is simply not served. v1 registry = the single configured origin.
    const headerOrigin = request.headers.get(PROVIDER_HEADER);
    const origin = headerOrigin ?? this.defaultOrigin;
    if (!origin) return text(502, 'mosetta runner: no provider (header or DEFAULT_PROVIDER_ORIGIN)');
    if (!this.registry.has(withSlash(origin))) {
      return text(403, `mosetta runner: bucket not served here (${origin})`);
    }
    const stores = storesFromSingleOrigin(origin);
    // the runner's registry: the explicit list from the installation env (with credentials) for
    // the default origin, otherwise derived from the origin. The registry is built HERE, never
    // asked from the target.
    const registry = this.explicitRegistry?.length && withSlash(origin) === withSlash(this.defaultOrigin)
      ? this.explicitRegistry
      : providersFromSingleOrigin(origin);
    const manager = new ProviderManager(registry, this.fetchImpl);
    const resolver = new StoreResolver(manager, stores, this.fetchImpl);

    if (!this.loader) return text(501, 'mosetta runner: no Worker Loader binding (LOADER)');

    // freshness epoch: dev probes the provider's version counter (bumps on every rebuild);
    // no probe (prod S3) → a 30s time bucket as the TTL. Beside it, where verdicts are kept (an
    // edge cache), the content's generation — what a kept verdict of a live page is valid for
    const selector = withSlash(origin);
    const [epoch, generation] = await Promise.all([
      timing.measure('epoch', () => this.epochFor(manager)),
      this.htmlCache ? timing.measure('generation', () => this.generationFor(manager, selector)) : Promise.resolve(null),
    ]);
    // which versions answered — what to compare with the store when an answer looks stale
    timing.add('versions', 0, `code=${shortTag(epoch)} content=${generation ? shortTag(generation) : 'none'}`);

    // a verdict kept at the edge spares the router — its start and every read it makes
    const verdictKey = this.verdictKeyFor(request, selector, epoch, generation);
    let verdict = verdictKey ? await timing.measure('verdict', () => this.keptVerdict(verdictKey)) : null;
    if (!verdict) {
      // caches/isolates are scoped by the registry SELECTOR (what the request picked) — the store
      // model itself carries no identity of its own
      let router: { fetch(request: Request): Promise<Response> };
      try {
        router = await timing.measure('router', () => this.routerFor(selector, registry, resolver, manager, epoch, granting));
      } catch (e) {
        return text(502, `mosetta runner: router unavailable (${msg(e)})`);
      }

      // the router gets the request BODYLESS — the body flows only into the target isolate — and,
      // like every isolate, without the session cookie (see inwardHeaders)
      const verdictRes = await timing.measure('route', () => router.fetch(new Request(request.url, { method: request.method, headers: inwardHeaders(request.headers) })));
      let wire: string;
      try {
        if (verdictRes.status !== 200) {
          throw new Error(`router answered ${verdictRes.status}: ${(await verdictRes.text()).slice(0, 200)}`);
        }
        wire = await verdictRes.text();
        verdict = parseWireVerdict(JSON.parse(wire));
      } catch (e) {
        return text(502, `mosetta runner: bad verdict (${msg(e)})`);
      }
      if (verdictKey && keepableVerdict(verdict)) await this.keepVerdict(verdictKey, wire);
    }

    if ('respond' in verdict) {
      const { status, headers, body } = verdict.respond;
      return new Response(body ?? null, { status, headers });
    }
    // the body is buffered BEFORE dispatching: a recompose response requires REPLAYING the
    // original request into a second composition — a stream cannot be replayed
    const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
    const replay = (recomposed = false) => {
      const headers = inwardHeaders(request.headers);
      if (recomposed) headers.set(RECOMPOSED_HEADER, '1');
      return new Request(request.url, { method: request.method, headers, body });
    };

    // a live page render is served from the edge cache under its revision AND the provider's
    // generation: the verdict is still computed on every request (it is the router that knows
    // the revision), only the render is skipped. Nothing is ever purged — a publish changes the
    // revision, a deploy of the code changes the generation. The generation matters because the
    // html pins every artifact by integrity: artifacts rebuilt under the same versioned address
    // would be refused by the browser against a page cached before the deploy.
    // a live page's render — its key and its isolate — answers to the content's generation too:
    // what its data says beyond its revision (the project's languages, an article list) changes
    // with any publish, and a new marker is the one way to have everything read anew
    const content = generation && CACHEABLE_ID_RE.test(verdict.isolate.cacheId) ? generation : null;
    const cacheKey = this.cacheKeyFor(request, verdict.isolate, epoch, content);
    if (cacheKey) {
      const hit = await timing.measure('cache', () => this.htmlCache!.match(cacheKey).catch(() => undefined));
      if (hit) return asServed(hit);
    }

    // a site is born with what it learned: the modules its pages needed beyond the router's set
    const learnedKey = isSiteIsolate(verdict.isolate) ? `${this.scope}|${selector}:${epoch}:${siteOf(verdict.isolate.cacheId)}` : null;
    const learnedNow = learnedKey ? await this.learnedModules(learnedKey, resolver, epoch) : null;
    const first = await this.runIsolate(verdict.isolate, replay(), resolver, selector, epoch, registry, granting, learnedNow?.modules ?? null, timing, content, learnedNow?.key ?? null);
    if (learnedKey && first.headers.has(RECOMPOSE_REFS_HEADER)) {
      // phase 2 BY REFERENCE: ids of the catalog, never code — taken from the public code store
      let ids: string[];
      try {
        ids = this.parseRecomposeRefs(await first.text());
      } catch (e) {
        return text(502, `mosetta runner: bad recompose request (${msg(e)})`);
      }
      const known = this.learned.get(learnedKey) ?? new Set<string>();
      for (const id of ids) known.add(id);
      this.learned.set(learnedKey, known);
      if (this.learned.size > ARTIFACT_LRU) this.learned.delete(this.learned.keys().next().value!);
      const grown = await this.learnedModules(learnedKey, resolver, epoch);
      timing.add('recompose', 0, `learned=${grown?.ids.length ?? 0}`);
      const second = await this.runIsolate(verdict.isolate, replay(true), resolver, selector, epoch, registry, granting, grown?.modules ?? null, timing, content, grown?.key ?? null);
      if (second.headers.has(RECOMPOSE_REFS_HEADER) || second.headers.has(RECOMPOSE_HEADER)) {
        return text(502, 'mosetta runner: recompose hop limit (1) exceeded');
      }
      if (cacheKey && second.status === 200) {
        const stored = new Response(second.clone().body, second);
        stored.headers.set(RENDER_CONTROL_HEADER, second.headers.get('cache-control') ?? '');
        stored.headers.set('Cache-Control', CACHE_STORE_CONTROL);
        waitUntil(this.htmlCache!.put(cacheKey, stored).catch(() => undefined));
      }
      return second;
    }
    if (cacheKey && first.status === 200 && !first.headers.has(RECOMPOSE_HEADER)) {
      // the stored copy carries its own freshness; the client's copy keeps the headers the render
      // chose. put() reads the whole body — it must not hold the streamed answer back, so the
      // host finishes it after the answer left
      const stored = new Response(first.clone().body, first);
      stored.headers.set(RENDER_CONTROL_HEADER, first.headers.get('cache-control') ?? '');
      stored.headers.set('Cache-Control', CACHE_STORE_CONTROL);
      waitUntil(this.htmlCache!.put(cacheKey, stored).catch(() => undefined));
    }
    if (!first.headers.has(RECOMPOSE_HEADER)) return first;

    // phase 2: reported modules are UNTRUSTED — validate names/size, same profile,
    // hop = 1 (a second recompose request is a refusal, not a third composition)
    let extra: Record<string, TWorkerModule>;
    try {
      extra = this.parseRecompose(new Uint8Array(await first.arrayBuffer()));
    } catch (e) {
      return text(502, `mosetta runner: bad recompose payload (${msg(e)})`);
    }
    const second = await this.runIsolate(verdict.isolate, replay(true), resolver, selector, epoch, registry, granting, extra, timing, content);
    if (second.headers.has(RECOMPOSE_HEADER)) {
      return text(502, 'mosetta runner: recompose hop limit (1) exceeded');
    }
    return second;
  }

  /**
   * The content's GENERATION MARKER (`generation.json`, rewritten by every publish and deletion),
   * conditionally: its ETag, or null when the store keeps none (dev) or cannot be read — then no
   * verdict is kept or reused.
   */
  private async generationFor(manager: ProviderManager, selector: string): Promise<string | null> {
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

  /**
   * Where a verdict is kept: the request's address under the project, the code's generation and
   * the content's — a verdict is a pure function of the three for the verdicts kept (a live page,
   * an action). No generation known → none.
   */
  private verdictKeyFor(request: Request, selector: string, epoch: string, generation: string | null): Request | null {
    if (!this.htmlCache || !generation) return null;
    const url = new URL(request.url);
    const key = new URL(`https://verdicts.mosetta.invalid/${encodeURIComponent(this.scope)}/${encodeURIComponent(url.host)}${url.pathname}`);
    url.searchParams.forEach((value, name) => key.searchParams.append(`q.${name}`, value));
    key.searchParams.set('selector', selector);
    key.searchParams.set('epoch', epoch);
    key.searchParams.set('generation', generation);
    return new Request(key.toString(), { method: 'GET' });
  }

  private async keptVerdict(key: Request): Promise<TWireVerdict | null> {
    try {
      const hit = await this.htmlCache!.match(key);
      return hit ? parseWireVerdict(JSON.parse(await hit.text())) : null;
    } catch {
      return null; // an unreadable copy — the router answers again
    }
  }

  // awaited: a small body, and a put left running after the answer may be cut off with it
  private async keepVerdict(key: Request, wire: string): Promise<void> {
    const stored = new Response(wire, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': CACHE_STORE_CONTROL } });
    await this.htmlCache!.put(key, stored).catch(() => undefined);
  }

  // GET + a cache + a live-page cacheId → the key is the request URL plus the revision and the
  // provider's generation. A key carrying both needs no purge; the Cache API demands a GET request.
  private cacheKeyFor(request: Request, iso: IIsolateInstruction, epoch: string, content: string | null): Request | null {
    if (!this.htmlCache || request.method !== 'GET' || !CACHEABLE_ID_RE.test(iso.cacheId)) return null;
    const url = new URL(request.url);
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
  private async learnedModules(key: string, resolver: StoreResolver, epoch: string): Promise<{ modules: Record<string, TWorkerModule>; key: string; ids: string[] } | null> {
    const known = this.learned.get(key);
    if (!known || known.size === 0) return null;
    const ids = [...known].sort();
    const codes = await Promise.all(ids.map(async (id) => {
      const located = resolver.locate({ store: 'provider-public', path: artifactPath(id) });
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
   * - the private aggregate (`modules.json` of private code): router and ssr descriptors;
   * - the public catalog (`modules.json` of public code): the entities and their integrities a
   *   page ships in its envelope. A browser-only module (an editor panel, a client block) is
   *   absent from the private aggregate, so a deploy that changes only it would leave the
   *   private ETag as it was — and a cached isolate or page would keep pinning the old bytes.
   * No ETag at all (the provider does not serve one) — the old fallback: a TTL bucket.
   */
  private async epochFor(manager: ProviderManager): Promise<string> {
    const now = Date.now();
    if (this.epochTtlMs > 0 && this.lastEpoch && now - this.lastEpoch.at < this.epochTtlMs) return this.lastEpoch.epoch;
    const epoch = await this.askEpoch(manager);
    this.lastEpoch = { at: now, epoch };
    return epoch;
  }

  private async askEpoch(manager: ProviderManager): Promise<string> {
    const [priv, pub] = await Promise.all([
      this.catalogTag(manager, 'private-code'),
      this.catalogTag(manager, 'public-code'),
    ]);
    if (!priv && !pub) return `t${Math.floor(Date.now() / 30_000)}`;
    return pub ? `${priv ?? ''}+${pub}` : priv!;
  }

  private async catalogTag(manager: ProviderManager, store: 'private-code' | 'public-code'): Promise<string | null> {
    const handle = manager.pick(store, 'conditionalGet');
    if (!handle) return null;
    const known = this.catalogTags.get(store) ?? null;
    try {
      const res = await handle.conditionalGet('modules.json', known);
      if (res.status === 304 && known) return known;
      const tag = res.ok ? res.headers.get('ETag') : null;
      await res.body?.cancel();
      if (tag) this.catalogTags.set(store, tag);
      return tag;
    } catch {
      return null; // provider unreachable — the caller falls back to the TTL bucket
    }
  }

  // The active router: config.json is RUNTIME data of the CONTENT store —
  // present → follow its ref (formula path modules/<full-id>/<full-id>.js in provider-private);
  // absent → the DEFAULT policy: the well-known defaultRouter.js alias of the DEFAULT
  // DISTRIBUTIVE (the provider the content store pairs with — selector header /
  // DEFAULT_PROVIDER_ORIGIN). A broken ref is a loud fetch error (502 upstream), not a silent
  // fallback.
  private async routerFor(
    selector: string,
    registry: readonly IProvider[],
    resolver: StoreResolver,
    manager: ProviderManager,
    epoch: string,
    grant: TCapabilityGrant,
  ) {
    let cached = this.routers.get(selector);
    if (!cached || cached.epoch !== epoch) {
      let path = 'defaultRouter.js';
      const content = manager.pick('content', 'get');
      const cfgRes = content ? await content.get('config.json').catch(() => null) : null;
      if (cfgRes?.ok) {
        const cfg = (await cfgRes.json().catch(() => null)) as { router?: unknown } | null;
        if (typeof cfg?.router === 'string' && /^[A-Za-z0-9_.-]+$/.test(cfg.router)) {
          path = `modules/${cfg.router}/${cfg.router}.js`;
        }
      }
      const ref = { store: 'provider-private' as const, path };
      // the code and its descriptor travel at once — two requests, one wait
      const [code, described] = await Promise.all([this.artifact(resolver.locate(ref)!, epoch), this.describe(ref, resolver, epoch)]);
      if (code === null) throw new Error(`${path} could not be fetched`);
      // private catalog: a known descriptor means delivery MUST match its SRI
      if (described?.integrity && (await sriOf(code)) !== described.integrity) {
        throw new Error(`integrity mismatch: ${described.id} does not match the catalog descriptor`);
      }
      cached = { epoch, code, isolateName: `router:${this.scope}|${selector}:${epoch}` };
      this.routers.set(selector, cached);
      if (this.routers.size > 8) this.routers.delete(this.routers.keys().next().value!);
    }
    const { code, isolateName } = cached;
    return this.loader!
      .get(isolateName, () => ({
        compatibilityDate: COMPAT_DATE,
        compatibilityFlags: COMPAT_FLAGS,
        mainModule: 'index.js',
        modules: { 'index.js': UNIVERSAL_GLUE_SOURCE, [ISOLATE_ENTRY_MODULE]: code },
        // The router READS: routes, documents, the project config — its providers are the
        // registry as an isolate may see it (web entries + read-only capabilities), the stubs next
        // to them. No key enters the isolate (ADR-0046). PROVIDER_ORIGIN is the single-origin
        // derivation input and the address for actions (DevContentTransport).
        env: (() => {
          const view = capabilityView(registry, 'read', grant);
          return { PROVIDER_ORIGIN: publicBaseOf(registry), PROVIDERS: view.providers, ...view.bindings };
        })(),
      }))
      .getEntrypoint();
  }

  private async runIsolate(
    iso: IIsolateInstruction,
    request: Request,
    resolver: StoreResolver,
    selector: string,
    epoch: string,
    registry: readonly IProvider[],
    grant: TCapabilityGrant,
    extraModules: Record<string, TWorkerModule> | null = null,
    timing: ServerTiming | null = null,
    // the content's generation a live page's isolate is valid for (its env carries the page)
    content: string | null = null,
    // a name for the extra modules when they are KNOWN by their ids (what a site learned): the
    // isolate is named by it instead of a hash of the bytes
    extraKey: string | null = null,
  ): Promise<Response> {
    if (Object.prototype.hasOwnProperty.call(iso.modules, 'index.js')) return text(502, 'mosetta runner: "index.js" is reserved for the glue');
    if (Object.prototype.hasOwnProperty.call(iso.modules, PAGE_MODULE)) return text(502, `mosetta runner: "${PAGE_MODULE}" is reserved for the page's document`);
    // modules reported by recomposition override neither the glue nor the verdict's explicit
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
    const name = `iso:${this.scope}|${selector}:${epoch}:${iso.cacheId}${suffix}${content ? `@${content}` : ''}`;
    const withExtra = (modules: Record<string, TWorkerModule>) => {
      for (const [extra, mod] of Object.entries(extraModules ?? {})) {
        if (modules[extra] === undefined) modules[extra] = mod;
      }
      return modules;
    };
    let ready: Record<string, TWorkerModule> | null = null;
    if (!this.composed.has(name)) {
      // a first composition: its failures are answered as such (a missing artifact, a mismatch)
      const compose = () => this.compose(iso, resolver, epoch);
      const composed = await (timing ? timing.measure('compose', compose) : compose());
      if (composed instanceof Response) return composed;
      ready = withExtra(composed);
      this.composed.add(name);
      if (this.composed.size > ARTIFACT_LRU) this.composed.delete(this.composed.values().next().value!);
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
          ...grantedEnv(iso, registry, grant),
          // a site knows its own map (what a page lacks is asked for by reference) and the
          // content generation its name carries (what it reads stays valid for its whole life)
          ...(site ? {
            [COMPOSED_ENV]: Object.keys(composedModules).filter((n) => n.endsWith('.js')).map((n) => n.slice(0, -'.js'.length)),
            [CONTENT_GENERATION_ENV]: content,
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
      return text(502, `mosetta runner: isolate ${iso.cacheId} failed (${msg(e)})`);
    }
  }

  /**
   * The verdict's modules with the glue, fetched AT ONCE — every module's code and its descriptor
   * in parallel (an SSR closure names dozens): the delivery integrity check, then the set's assets.
   * A failure is the answer for the request — the first one in the verdict's order.
   */
  private async compose(iso: IIsolateInstruction, resolver: StoreResolver, epoch: string): Promise<Record<string, TWorkerModule> | Response> {
    const fetched = await Promise.all(Object.entries(iso.modules).map(async ([name, ref]) => {
      const located = resolver.locate(ref);
      if (!located) return { name, ref, located: false as const, code: null, described: null };
      const [code, described] = await Promise.all([this.artifact(located, epoch), this.describe(ref, resolver, epoch)]);
      return { name, ref, located: true as const, code, described };
    }));
    const modules: Record<string, TWorkerModule> = { 'index.js': UNIVERSAL_GLUE_SOURCE };
    for (const { name, ref, located, code, described } of fetched) {
      if (!located) return text(502, `mosetta runner: unresolvable store ref for "${name}"`);
      if (code === null) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name, store: ref.store, path: ref.path });
      modules[name] = code;
      // private catalog: the descriptor next to the monolith — delivery integrity check
      // plus the set's assets (wasm as declared modules)
      if (described) {
        if (described.integrity && (await sriOf(code)) !== described.integrity) {
          return errorJson(502, { code: 'INTEGRITY_MISMATCH', name, id: described.id });
        }
        const missing = await this.composeAssets(modules, described, resolver, epoch);
        if (missing) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name: missing, store: ref.store });
      }
    }
    // the page's document, as a module beside the code (the env it used to ride in is bounded —
    // 1 MiB on Cloudflare — and a long page in many languages is past it); the glue imports it
    // and hands it to the entry as `env.PAGE`. JSON is a JS expression (ES2019), as it is
    if (iso.data && Object.prototype.hasOwnProperty.call(iso.data, 'PAGE')) {
      modules[PAGE_MODULE] = `export default ${JSON.stringify((iso.data as { PAGE: unknown }).PAGE)};\n`;
    }
    return modules;
  }

  // Descriptor for a formula-shaped ref modules/<id>/<id>.js (co-located json) or for the
  // well-known defaultRouter.js alias (an aggregate entry with a wellKnown pointer). A missing
  // descriptor is not an error: a provider without a catalog composes as before, unchecked.
  private async describe(ref: IModuleRef, resolver: StoreResolver, epoch: string): Promise<IPrivateDescriptor | null> {
    if (ref.store !== 'provider-private') return null;
    try {
      const m = MODULE_PATH_RE.exec(ref.path);
      if (m) {
        const located = resolver.locate({ store: 'provider-private', path: `modules/${m[1]}/${m[1]}.json` });
        const raw = located ? await this.artifact(located, epoch) : null;
        return raw === null ? null : asDescriptor(JSON.parse(raw));
      }
      if (ref.path === 'defaultRouter.js') {
        const located = resolver.locate({ store: 'provider-private', path: 'modules.json' });
        const raw = located ? await this.artifact(located, epoch) : null;
        if (raw === null) return null;
        const list = JSON.parse(raw) as unknown[];
        if (!Array.isArray(list)) return null;
        const hit = list.find((d) => (d as { wellKnown?: unknown })?.wellKnown === 'defaultRouter.js') as
          { wellKnownIntegrity?: unknown; integrity?: unknown } | undefined;
        // the alias has its own bytes (different map comment) — its SRI lives in wellKnownIntegrity
        return hit ? asDescriptor({ ...hit, integrity: hit.wellKnownIntegrity ?? hit.integrity }) : null;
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
  ): Promise<string | null> {
    for (const asset of described.assets ?? []) {
      if (!asset.endsWith('.wasm')) continue;
      if (modules[asset] !== undefined) continue; // an explicit verdict name wins
      const located = resolver.locate({ store: 'provider-private', path: `modules/${described.id}/${asset}` });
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

  private async artifact(located: ILocated, epoch: string): Promise<string | null> {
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
    const edgeKey = this.htmlCache ? new Request(`https://artifacts.mosetta.invalid/?key=${encodeURIComponent(`${this.scope}|${key}`)}`) : null;
    const kept = edgeKey ? await this.htmlCache!.match(edgeKey).catch(() => undefined) : undefined;
    let code: string;
    if (kept) {
      code = await kept.text();
    } else {
      const res = await located.read();
      if (!res.ok) return null;
      code = await res.text();
      // awaited: a put left running after the answer may be cut off with it
      if (edgeKey) await this.htmlCache!.put(edgeKey, new Response(code, { headers: { 'cache-control': ARTIFACT_STORE_CONTROL } })).catch(() => undefined);
    }
    this.artifacts.set(key, code);
    if (this.artifacts.size > ARTIFACT_LRU) this.artifacts.delete(this.artifacts.keys().next().value!);
    return code;
  }
}
