import { FactoryContentStores } from './factory/contentStores';
import type { TRequestExecution } from './factory/requestExecution';
export type { TRequestExecution, IRequestExecution, IExecutionTarget } from './factory/requestExecution';
// THE FACTORY GATE (ADR-0053, ADR-0071): decides where a request goes — an action line, a preview
// line or the site line — looks in the mosaic cache, merges the tile host descriptors of the site
// into one factory tile descriptor, and lays the lines from the tiles they need. It never decides
// which page an address names: the site line does. (Wire names stay: `PROVIDERS`, `modules.json`,
// the `site:`/`sa:` line names, the Server-Timing labels.)
import { ISOLATE_ENTRY_MODULE, CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSE_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER, storesFromSingleOrigin } from '@mosetta/router/core';
import { ACTION_ROUTE_PREFIX, actionLineInstruction, CACHE_KEY_PARAM, pageCallerWord, defaultRootRendererOf, disabledDistributionsOf, normalizedSiteUrl, manifestAtLatestTools, siteLineInstruction, siteLineSet } from './siteComposition';

// the header a host names a project's disconnected distributions in (ADR-0059) — read per request
export { DISABLED_DISTRIBUTIONS_HEADER } from './siteComposition';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, encodeBlock, encodeEndpoint, ENDPOINT_HEADER, IDENTITY_HEADER, parseBlock, serverActionRoute, SERVICE_CALL_HEADER, SITE_HEADER, parseEndpoint } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { actionCallOf, endpointCallOf, ledEndpoint, matchEndpoint, offersOf, serverToolLeadOf, servicesOffered } from './siteEndpoints';
import { BlockReader, blockFitsModule } from './blockReader';
import { draftConnectorsOf, parsePreviewOverride, PREVIEW_OVERRIDE_HEADER } from './previewOverride';
import type { IPreviewOverride, TOverrides } from './previewOverride';
import { tileHostsOf, PRIMARY_TILE_HOST, parseStoreConnectors, StoreConnectors, connectorsFromSingleOrigin } from '@mosetta/stores';
import { createStoreCapability, storeGrantFor } from './storeGrant';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import type { IStoreConnector } from '@mosetta/stores';
import type { ILineInstruction } from '@mosetta/router/core';
import type { IRenderEnv, IResponseCache, IWorkerLoader } from './types';
import { ServerTiming, withServerTiming } from './serverTiming';
import { withBoundedBrowserCaching } from './browserCaching';
import { iconAddressOf, SITE_ICON_HEADER } from './seo';
import { siteIconAddress, siteIconTagOf } from '@mosetta/content/siteIcon';
import type { ISiteIconPointer } from '@mosetta/content/siteIcon';
import { ARTIFACT_LRU, BLOCK_WORD_MAX, CACHEABLE_ID_RE, CACHE_STORE_CONTROL, EMPTY_FTD, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER, PROVIDER_HEADER, RENDER_CONTROL_HEADER, StoreResolver, asServed, handOverRecord, iconTagOf, inwardHeaders, isEngineId, isSiteIsolate, outward, shortTag, text, withSlash } from './factory/shared';
import type { IGrants, TDatabaseGrant, TRequestStoreGrant, TSecretsGrant } from './factory/shared';
import { TRACE_ID_HEADER } from '@mosetta/telemetry';
import type { IClientTelemetryConfig, RequestTrace } from '@mosetta/telemetry';
export { CACHEABLE_ID_RE, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER } from './factory/shared';
export type { TDatabaseGrant, TRequestStoreGrant, TSecretsGrant, TStoreView } from './factory/shared';

export interface IFactoryTelemetry {
  readonly trace: RequestTrace;
  readonly clientConfigFor?: (matched: { readonly route: string; readonly pageId: string }) => Promise<IClientTelemetryConfig | null>;
}

function safeTelemetryJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function appendTelemetryScript(response: Response, config: IClientTelemetryConfig): Response {
  const tag = `\n<script id="mosettaTelemetry" type="application/json">${safeTelemetryJson(config)}</script>`;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  if (!response.body) {
    return new Response(tag, { status: response.status, statusText: response.statusText, headers });
  }
  const encoder = new TextEncoder();
  const tail = encoder.encode(tag);
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.enqueue(tail);
        controller.close();
        return;
      }
      if (value) controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}
import { ignoredQueryOfManifest, SiteKnowledge } from './factory/siteKnowledge';
import { LineRunner } from './factory/lineRunner';

/** what every browser asks a site for, and what its pages link to as their icon */
const FAVICON_PATH = '/favicon.ico';

/**
 * The runner's answer to its host for a service's call (SERVICE_CALL_HEADER): nothing run here, the
 * block it is called from in BLOCK_HEADER — the host sends it on to the publisher.
 */
function serviceHandOver(block: IBlock | null): Response {
  const headers = new Headers({ [SERVICE_CALL_HEADER]: '1', 'cache-control': 'no-store' });
  const word = block ? encodeBlock(block) : null;
  if (word && word.length <= BLOCK_WORD_MAX) headers.set(BLOCK_HEADER, word);
  else if (word) console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${word.length} bytes) — the service is told of no block`);
  return new Response(null, { status: 204, headers });
}

/** STAGE 1's answer: the site a request is for */
interface ISiteAsked {
  readonly selector: string;
  readonly registry: readonly IStoreConnector[];
  readonly manager: StoreConnectors;
  readonly resolver: StoreResolver;
  /** the look asked with — blocks from drafts (the tab's and the page draft's), or none */
  readonly override: IPreviewOverride | null;
  /** the tab's own look — what the page's blocks call their actions with */
  readonly tab: IPreviewOverride | null;
  /** the code's epoch, the content's generation (null: none known — nothing is kept) */
  readonly epoch: string;
  readonly generation: string | null;
  /** the site's atomic manifest read once for this request (undefined when skipped; null when store failed) */
  readonly manifest?: ISiteManifest | null;
}

/** STAGE 2's answer: where the request goes */
interface ILineChosen {
  readonly iso: ILineInstruction;
  /** the request's address as the line sees it (a page's normalized) */
  readonly url: URL;
  readonly preview: boolean;
  /** the address as an engine hand-over is remembered by */
  readonly address: string;
  readonly disabled: readonly string[];
  /** the generation the live site is told it was read at — null for actions and previews */
  readonly vouched: string | null;
  /** the block a server action is called from */
  readonly block: IBlock | null;
  /** the address of the site a handler is told it answers */
  readonly endpointWord: string | null;
  /** an address bound to an action: the call the action gets (its own route; a GET's query as its body) */
  readonly call?: { readonly url: string; readonly method: string; readonly body: string | null };
}

export class FactoryGate {
  private readonly fetchImpl: typeof fetch;

  /** what the site is — its code's epoch, its content's generation, its catalogs, roots and config */
  private readonly knowledge: SiteKnowledge;

  /** how a line runs — composed, loaded, learning on the way */
  private readonly lines: LineRunner;

  // the serviceability registry: which content buckets this runner serves. Keys for private
  // stores live HERE (config), never in requests. v1: the single configured origin, no keys (dev);
  // the platform grows this into a tenant registry.
  private readonly registry: Set<string>;

  // bounded caches: artifact texts per epoch|url (LRU), the catalog and roots per selector. Isolates
  // themselves are cached by the Worker Loader under epoch-qualified names — a provider rebuild
  // bumps the epoch, so EVERYTHING (monoliths, ssr, sites) is fresh after a rebuild.

  /**
   * The engine an ADDRESS was handed over to (ADR-0053): a page whose root is of another ssr
   * facet than the site's default — its requests go to that engine's site from the start.
   */
  private readonly engines = new Map<string, string>();

  /** the block a server action is called from, read where the call says it is (its pages' revisions kept) */
  private readonly blocks = new BlockReader();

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
    this.knowledge = new SiteKnowledge(epochTtlMs);
    this.lines = new LineRunner(loader, scope, this.fetchImpl, mosaicCache, this.knowledge);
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
  /**
   * `database` — the host's grant of the project's own database to a server action's isolate (an
   * RPC stub fixed to the project). Without it an action has none: asking fails, saying so.
   */
  async fetch(request: Request, _env?: IRenderEnv, grant?: TRequestStoreGrant, waitUntil?: (work: Promise<unknown>) => void, secrets?: TSecretsGrant, actionGrants?: readonly IStoreConnector[], outbound?: unknown, database?: TDatabaseGrant, execution?: TRequestExecution, telemetry?: IFactoryTelemetry): Promise<Response> {
    const timing = new ServerTiming();
    const grants: IGrants = {
      viewKey: grant?.viewKey ?? null,
      store: grant ?? ((g, asked, view, assets) => createStoreCapability(storeGrantFor(g, asked, view, assets), this.fetchImpl)),
      secrets: secrets ?? null,
      database: database ?? null,
      actions: actionGrants ?? this.actionGrants,
      actionsKey: actionGrants ? actionGrants.map((g) => g.name).sort().join(',') : null,
      outbound: outbound ?? null,
      callerOutbound: null,
    };
    const rawAnswer = await this.serve(request, grants, timing, waitUntil ?? ((work) => void work), execution, telemetry);
    let enriched = rawAnswer;
    if (telemetry) {
      const matchedRoute = rawAnswer.headers.get(MATCHED_ROUTE_HEADER) ?? '';
      const matchedPage = rawAnswer.headers.get(MATCHED_PAGE_HEADER) ?? '';
      const degraded = rawAnswer.headers.has(DEGRADED_HEADER);
      const pathname = new URL(request.url).pathname;
      if (matchedRoute || matchedPage) {
        telemetry.trace.enrich({
          ...(matchedRoute ? { route: matchedRoute } : {}),
          ...(matchedPage ? { pageId: matchedPage } : {}),
        });
        telemetry.trace.step('route.matched', 'route', { statusCode: rawAnswer.status });
      }
      if (pathname.startsWith(ACTION_ROUTE_PREFIX)) {
        telemetry.trace.step('action.call', 'action', {
          statusCode: rawAnswer.status,
          level: rawAnswer.status >= 500 ? 'error' : rawAnswer.status >= 400 ? 'warn' : 'info',
          attrs: { actionPath: pathname },
        });
      } else if (rawAnswer.headers.get('content-type')?.includes('text/html')) {
        telemetry.trace.step(degraded ? 'ssr.degraded' : 'ssr.render', 'ssr', {
          statusCode: rawAnswer.status,
          level: degraded ? 'warn' : rawAnswer.status >= 500 ? 'error' : 'info',
        });
        if (rawAnswer.status === 200 && telemetry.clientConfigFor) {
          const clientConfig = await telemetry.clientConfigFor({ route: matchedRoute, pageId: matchedPage }).catch(() => null);
          if (clientConfig) enriched = appendTelemetryScript(rawAnswer, clientConfig);
        }
      }
    }
    const answer = outward(enriched);
    // no answer may be kept by a browser longer than the bound — whatever the isolate said
    const bounded = withBoundedBrowserCaching(answer);
    if (bounded !== answer) {
      console.warn(`[mosetta factory gate] browser caching bounded for ${new URL(request.url).pathname}: ${answer.headers.get('cache-control') ?? answer.headers.get('expires') ?? `${answer.status} without Cache-Control`}`);
    }
    return withServerTiming(bounded, timing);
  }

  /**
   * THE PIPELINE — a request through four stages, each a step of its own below:
   *
   *   1. siteAsked   — which site: its stores (from the runner's own registry, never the request's
   *                    word), the look it is asked with (blocks from drafts), its code's epoch and
   *                    its content's generation;
   *   2. lineFor     — where the request goes (ADR-0053): the site's offers, an ADDRESS of the
   *                    site (a handler, the request whole), a server action, or a page of the SITE;
   *   3. answer      — the line run: a page's render kept at the edge served without waking the
   *                    site, an address of another engine handed over, a whole render kept for the
   *                    next visitor;
   *   (4. outward    — what leaves, in `fetch`: the platform's cookie never, browser caching bounded.)
   */
  private async serve(request: Request, grants: IGrants, timing: ServerTiming, waitUntil: (work: Promise<unknown>) => void, execution?: TRequestExecution, telemetry?: IFactoryTelemetry): Promise<Response> {
    // socket readiness — answered by the runner itself (the code may not even be fetchable yet)
    if (new URL(request.url).pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
    const site = await this.siteAsked(request, timing, grants);
    if (site instanceof Response) return site;
    // the site's own icon — its content says which (siteIcon.ts): its pages wear it in place of the
    // host's default, and the site answers for it at /favicon.ico
    const { pathname } = new URL(request.url);
    let asked = request;
    if (!pathname.startsWith(ACTION_ROUTE_PREFIX)) {
      const own = site.manifest !== undefined
        ? (site.manifest?.icon ?? null)
        : await timing.measure('icon', () => this.knowledge.siteIconFor(site.manager, site.selector, site.generation));
      if (pathname === FAVICON_PATH && (request.method === 'GET' || request.method === 'HEAD')) return this.favicon(request, site, own);
      if (own) {
        const headers = new Headers(request.headers);
        headers.set(SITE_ICON_HEADER, siteIconAddress(own.tag));
        asked = new Request(request, { headers });
      }
    }
    const line = await this.lineFor(asked, site, grants, timing);
    if (line instanceof Response) return line;
    if (execution && line.iso.cacheId.startsWith('sa:')) {
      const routedSource = line.iso.modules[ISOLATE_ENTRY_MODULE];
      if (!routedSource) return text(502, 'mosetta factory gate: action source is missing');
      // Admission and materialization use the same immutable router-owned monolith reference.
      const source = Object.freeze({ ...routedSource });
      const checkedLine = { ...line, iso: { ...line.iso, modules: { ...line.iso.modules, [ISOLATE_ENTRY_MODULE]: source } } };
      const context = await execution(asked, { moduleId: line.iso.cacheId.slice(3), source, sourceUrl: site.resolver.locate(source)?.url ?? null,
        endpoint: parseEndpoint(line.endpointWord) });
      if (context instanceof Response) return context;
      const answer = await this.answer(context.request, site, checkedLine, {
        ...grants,
        store: context.store ?? grants.store,
        secrets: context.secrets === undefined ? grants.secrets : context.secrets,
        database: context.database === undefined ? grants.database : context.database,
        callerOutbound: context.callerOutbound ?? null,
        personal: context.personal ?? null,
        platform: context.platform ?? null,
        code: context.code ?? null,
      }, timing, waitUntil, telemetry);
      if (context.personal || context.platform || context.code || context.store || grants.viewKey) {
        const headers = new Headers(answer.headers);
        headers.set('cache-control', 'private, no-store');
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
      }
      return answer;
    }
    return this.answer(asked, site, line, grants, timing, waitUntil, telemetry);
  }

  /**
   * /favicon.ico — asked by every browser, and what the site's pages link to: the site's own icon
   * (its picture as the content keeps it — an address that names the picture may be kept for long),
   * else the host's default (the header only a host sets), else nothing here.
   */
  private async favicon(request: Request, site: ISiteAsked, own: ISiteIconPointer | null): Promise<Response> {
    if (own) {
      const picture = await this.knowledge.siteIconPictureFor(site.manager, site.selector, own.tag);
      if (picture) {
        const named = siteIconTagOf(new URL(request.url)) === own.tag;
        return new Response(request.method === 'HEAD' ? null : picture.body as BodyInit, { headers: {
          'content-type': picture.type,
          'cache-control': named ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
          // an SVG opened as a document runs nothing and reaches nowhere
          'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
          'x-content-type-options': 'nosniff',
        } });
      }
    }
    const fallback = iconAddressOf(request.headers.get(SITE_ICON_HEADER));
    if (fallback?.startsWith('data:image/svg+xml,')) {
      return new Response(request.method === 'HEAD' ? null : decodeURIComponent(fallback.slice('data:image/svg+xml,'.length)), {
        headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'' },
      });
    }
    if (fallback?.startsWith('https://')) return new Response(null, { status: 302, headers: { location: fallback, 'cache-control': 'public, max-age=3600' } });
    return text(404, 'no icon here');
  }

  /**
   * STAGE 1 — the site a request is for. The provider header is a SELECTOR only: the runner serves
   * exactly the buckets in its own registry (and holds their keys itself); an unregistered origin is
   * simply not served.
   */
  private async siteAsked(request: Request, timing: ServerTiming, grants: IGrants): Promise<ISiteAsked | Response> {
    const origin = request.headers.get(PROVIDER_HEADER) ?? this.defaultOrigin;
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
    const page = await this.knowledge.pageDraftOverridesOf(request, new FactoryContentStores(registry, this.fetchImpl, grants.store, request));
    const override = page ? parsePreviewOverride([page, tab?.key].filter(Boolean).join(',')) : tab;
    const ownSources = tileHostsOf(registry);
    if (override) registry = [...registry, ...draftConnectorsOf(registry, override)];
    const manager = new FactoryContentStores(registry, this.fetchImpl, grants.store, request);
    // the site's code sources (ADR-0070): the host first, then the rest — catalogs of every one
    const sources = tileHostsOf(registry);
    const resolver = new StoreResolver(manager, stores, this.fetchImpl, sources[0] ?? PRIMARY_TILE_HOST);

    if (!this.loader) return text(501, 'mosetta factory gate: no Worker Loader binding (LOADER)');

    // freshness epoch: dev probes the provider's version counter (bumps on every rebuild);
    // no probe (prod S3) → a 30s time bucket as the TTL. Beside it, one read of `manifest.json`
    // yields the content generation, icon pointer, query policy, endpoints and roots together
    const selector = withSlash(origin);
    const action = new URL(request.url).pathname.startsWith(ACTION_ROUTE_PREFIX);
    const needManifest = !action || this.mosaicCache !== null;
    const [epoch, content] = await Promise.all([
      timing.measure('epoch', () => this.knowledge.tileGenerationFor(manager, ownSources)),
      needManifest
        ? timing.measure('generation', () => this.knowledge.siteManifestFor(manager, selector, this.mosaicCache !== null))
        : Promise.resolve({ generation: null, manifest: undefined }),
    ]);
    const generation = this.mosaicCache ? content.generation : null;
    // which versions answered — what to compare with the store when an answer looks stale
    timing.add('versions', 0, `code=${shortTag(epoch)} content=${generation ? shortTag(generation) : 'none'}`);
    return { selector, registry, manager, resolver, override, tab, epoch, generation, manifest: content.manifest };
  }

  /**
   * STAGE 2 — WHERE THE REQUEST GOES (ADR-0053), decided from data the runner holds: what the
   * site's modules offer, an ADDRESS of the site by its route (siteEndpoints.ts), a server action
   * by its path, every other request a page of the project's SITE (which answers its 404, 410,
   * robots and sitemap itself) — or the preview of a draft, by its token.
   */
  private async lineFor(request: Request, site: ISiteAsked, grants: IGrants, timing: ServerTiming): Promise<ILineChosen | Response> {
    const { selector, registry, manager, override, tab, epoch, generation } = site;
    const asked = new URL(request.url);
    const action = asked.pathname.startsWith(ACTION_ROUTE_PREFIX);
    // a page's address as the site renders it and the edge keeps it: the parameters the project
    // ignores taken off, the rest in one order — one page, one render, one kept copy
    const ignored = site.manifest !== undefined
      ? ignoredQueryOfManifest(site.manifest)
      : await this.knowledge.ignoredQueryFor(manager, selector, generation);
    const url = action ? asked : normalizedSiteUrl(asked, ignored);
    const preview = url.searchParams.has('previewToken');
    const address = `${this.scope}|${selector}:${epoch}:${preview ? 'preview' : 'live'}:${url.pathname}`;
    // the distributions this project disconnected — the platform's Worker says, per request
    const disabled = disabledDistributionsOf(request.headers);
    const chosen = { url, preview, address, disabled, vouched: !action && !preview ? generation : null };
    const catalog = (look: IPreviewOverride | null = null) => timing.measure('catalog', () => this.knowledge.tileDescriptorFor(manager, registry, selector, epoch, look));

    // what the site's modules offer — their tools and handlers, as their builds described them
    if (action && url.pathname === ACTION_ROUTE_PREFIX && (request.method === 'GET' || request.method === 'HEAD')) {
      const snap = await catalog();
      if (!snap) return text(503, 'mosetta factory gate: the catalogs did not answer — try again');
      // and the palettes it offers other sites as services (the publisher's own: it holds their server)
      const services = servicesOffered(snap.entities, (id) => snap.privateTileHostOf?.has(id) ?? false);
      return new Response(JSON.stringify({ modules: offersOf(snap.offers ?? new Map(), disabled), ...(services.length ? { services } : {}) }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    // read once for both: an address is looked for in them, the site is composed from them (undefined
    // — not read here; null — the store failed, and is not asked twice in one request)
    const written = !action
      ? (site.manifest !== undefined
        ? (site.manifest ? site.manifest.roots : null)
        : (!preview ? await this.knowledge.blueprintManifestFor(manager, selector, generation) : undefined))
      : undefined;
    const matched = !preview && written ? matchEndpoint(written, url) : null;
    if (matched) {
      // an ADDRESS of the site: the handler it points at answers the request whole — the editor's own
      // modules at their latest, the site's as published
      const snap = await catalog();
      const endpoint = ledEndpoint(matched, serverToolLeadOf(snap?.catalog ?? {}, snap?.privateTileHostOf?.keys() ?? []));
      const { module, kind } = endpoint.entry;
      const path = serverActionRoute(module, (kind === 'action' ? endpoint.entry.action : endpoint.entry.handler) ?? '');
      const iso = actionLineInstruction(path, registry, disabled, grants.actions, snap);
      if (iso instanceof Response) return iso;
      // an action bound to the address answers it as a call at its own route; a handler, the request whole
      return kind === 'action'
        ? { ...chosen, iso, block: null, endpointWord: null, call: actionCallOf(request, url, path) }
        : { ...chosen, iso, block: null, endpointWord: encodeEndpoint(endpointCallOf(endpoint)) };
    }
    if (action) {
      const fullId = url.pathname.slice(ACTION_ROUTE_PREFIX.length).split('/').filter(Boolean)[0] ?? '';
      // the block a server action is called from, as the page holds it — its settings vouched for
      const from = request.headers.get(BLOCK_ORIGIN_HEADER);
      const content = from ? manager.pick('content', 'get') : null;
      const readBlock = (overrides?: TOverrides): Promise<IBlock | null> => (from && content
        ? timing.measure('block', () => this.blocks.read(from, fullId, (key) => content.get(key), { store: selector, draftAccess: request.headers.get(DRAFT_ACCESS_HEADER) === '1', generation, overrides }))
        : Promise.resolve(null));
      // a palette taken as a service: its server runs at its publisher — the host asks for the block alone
      if (request.headers.has(SERVICE_CALL_HEADER)) return serviceHandOver(await readBlock());
      // a module runs only when the site's catalogs name it, read from the source that holds it
      const snap = await catalog(override);
      const iso = actionLineInstruction(url.pathname, registry, disabled, grants.actions, snap);
      if (iso instanceof Response) return iso;
      // a service's call: the block as the consumer's host read it, when it is the action's palette's
      const given = request.headers.get(BLOCK_GIVEN_HEADER);
      if (given !== null) {
        const block = parseBlock(given);
        return { ...chosen, iso, block: block && blockFitsModule(block.reference, fullId) ? block : null, endpointWord: null };
      }
      return { ...chosen, iso, block: await readBlock(snap?.overrides), endpointWord: null };
    }
    const iso = await timing.measure('route', () => this.siteFor(manager, selector, epoch, generation, registry, preview, this.engines.get(address) ?? null, url, disabled, override, tab?.key ?? null, written));
    if (iso instanceof Response) return iso;
    return { ...chosen, iso, block: null, endpointWord: null };
  }

  /**
   * STAGE 3 — the line run and its answer kept. A live page's render is served from the edge cache
   * under the site's set AND the content's generation — nothing is ever purged: a publish changes
   * the generation, a deploy the epoch (the html pins every artifact by integrity: artifacts rebuilt
   * under the same versioned address would be refused by the browser against a page cached before
   * the deploy). No generation known (a store without the marker): nothing kept — a copy could not be
   * told stale. The site's icon the host handed over is part of the render: a copy kept under one
   * icon never answers for another.
   */
  private async answer(request: Request, site: ISiteAsked, line: ILineChosen, grants: IGrants, timing: ServerTiming, waitUntil: (work: Promise<unknown>) => void, telemetry?: IFactoryTelemetry): Promise<Response> {
    const { selector, registry, manager, resolver, override, tab, epoch, generation } = site;
    const { url, preview, address, vouched, endpointWord } = line;
    let iso = line.iso;
    // the body is buffered BEFORE dispatching: a recompose response requires REPLAYING the
    // original request into a second composition — a stream cannot be replayed
    const call = line.call;
    const method = call?.method ?? request.method;
    const body = call?.body ?? (request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer());
    let blockWord = line.block ? encodeBlock(line.block) : null;
    if (blockWord && blockWord.length > BLOCK_WORD_MAX) {
      console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${blockWord.length} bytes) — the action is told of no block`);
      blockWord = null;
    }
    // the request as the isolate gets it: the runner's own words on it, the platform's cookie never
    const replay = (flags: { recomposed?: boolean; engine?: string | null }) => {
      const headers = inwardHeaders(request.headers);
      if (flags.recomposed) headers.set(RECOMPOSED_HEADER, '1');
      if (flags.engine) headers.set(SITE_ENGINE_HEADER, flags.engine);
      // the live site is told the content generation this request was read at: it keeps what it
      // read while the generation stays the same (it is named by its code, not by the content)
      if (vouched) headers.set(CONTENT_GENERATION_HEADER, vouched);
      if (blockWord) headers.set(BLOCK_HEADER, blockWord);
      if (endpointWord) headers.set(ENDPOINT_HEADER, endpointWord);
      if (telemetry?.trace.traceId) headers.set(TRACE_ID_HEADER, telemetry.trace.traceId);
      // a GET's query made the action's input: it is JSON now
      if (call?.body) headers.set('content-type', 'application/json');
      // A public render receives neither an authenticated identity nor a transferable key.
      if (isSiteIsolate(iso)) {
        headers.delete(SITE_HEADER);
        headers.delete('authorization');
        headers.delete(PROJECT_ACCESS_HEADER);
        const who = pageCallerWord(headers.get(IDENTITY_HEADER));
        if (who) headers.set(IDENTITY_HEADER, who);
        else headers.delete(IDENTITY_HEADER);
      }
      // the caller's leaving goes along: the isolate's request signal aborts with it (a stream stops)
      return new Request(call?.url ?? url.toString(), { method, headers, body, signal: request.signal });
    };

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
      const handed = await this.siteFor(manager, selector, epoch, generation, registry, preview, next, url, disabledDistributionsOf(request.headers), override, tab?.key ?? null, site.manifest !== undefined ? (site.manifest ? site.manifest.roots : null) : undefined);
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
      if (word === null) {
        telemetry?.trace.step('cache.hit', 'edge', { statusCode: found.status });
        return asServed(found);
      }
      // read, not cancelled: a cache's copy may be one branch of a tee, whose cancel waits for the other
      await found.text();
      const moved = await moveTo(word);
      if (moved) return moved;
    }

    let answer = await this.lines.runLearning(iso, replay, engine ? { engine } : {}, resolver, selector, epoch, registry, grants, timing, override?.key ?? null);
    if (engine === null && isSiteIsolate(iso) && answer.headers.has(SITE_ENGINE_HEADER)) {
      const word = answer.headers.get(SITE_ENGINE_HEADER) ?? '';
      await answer.body?.cancel();
      // the word is kept where this site's render would be: the next instance to see the address
      // learns its engine from the edge, without waking this site
      if (cacheKey && isEngineId(word)) waitUntil(this.mosaicCache!.put(cacheKey, handOverRecord(word)).catch(() => undefined));
      const moved = await moveTo(word);
      if (moved) return moved;
      answer = await this.lines.runLearning(iso, replay, { engine }, resolver, selector, epoch, registry, grants, timing, override?.key ?? null);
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
   * The SITE's composition for a request (ADR-0053): the project's engine — the one an address
   * was handed over to, else the root most published pages use — and the closure of what its
   * pages and the prefabs name. A preview of a project with nothing published yet takes the
   * engine of its own draft's root.
   */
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
    const [read, written] = await Promise.all([this.knowledge.tileDescriptorFor(manager, registry, selector, epoch, override), readAlready !== undefined ? readAlready : this.knowledge.blueprintManifestFor(manager, selector, generation)]);
    const snap = read ?? EMPTY_FTD;
    if (!written) return text(503, 'mosetta factory gate: the content store did not answer — try again');
    // the pages' tools at their latest: the engine is the newest editor's, whatever root a page names;
    // in a look with overrides, the blocks overridden at their drafts
    const roots = manifestAtLatestTools(written, snap.catalog, snap.overrides);
    const chosen = engine ?? defaultRootRendererOf(roots) ?? (preview ? await this.knowledge.previewRootRenderer(manager, url, snap.catalog) : null);
    if (!chosen) return text(404, 'mosetta factory gate: nothing is published here');
    return siteLineInstruction({ engine: chosen, preview, set: siteLineSet(roots, snap, chosen, disabled), registry, snap, disabled, ...(override && snap.overrides ? { override: { key: override.key, overrides: snap.overrides, look } } : {}) });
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
}
