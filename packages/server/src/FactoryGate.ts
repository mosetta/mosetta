// THE FACTORY GATE: decides where a request goes — an action line, a preview
// line or the site line — looks in the mosaic cache, merges the tile host descriptors of the site
// into one factory tile descriptor, and lays the lines from the tiles they need.
import { ISOLATE_ENTRY_MODULE, storesFromSingleOrigin } from '@mosetta/router/core';
import { EXTENSION_POINT_PATH, HostContextCodec } from '@mosetta/server-action/core';
import { connectorsFromSingleOrigin, parseStoreConnectors, PRIMARY_TILE_HOST, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { siteIconAddress } from '@mosetta/content/siteIcon';
import { BlockReader } from './blockReader';
import { withBoundedBrowserCaching } from './browserCaching';
import { applyAdmittedCacheControl, guardActionJsonBody, isServerCachedAction, mergeActionExecutionGrants } from './factory/actionCache';
import { FactoryContentStores } from './factory/contentStores';
import { serveExtensionPointInGate } from './factory/extensionPointGate';
import { runAndCacheAnswer } from './factory/gateAnswer';
import { chooseLineFor } from './factory/gateRouting';
import type { IGateDeps, ILineChosen, ISiteAsked } from './factory/gateRouting';
import { applyGateTelemetry, createTelemetryGrant, serveFavicon } from './factory/gateTelemetry';
import type { IFactoryTelemetry } from './factory/gateTelemetry';
import { LineRunner } from './factory/lineRunner';
import type { TRequestExecution } from './factory/requestExecution';
import { ARTIFACT_LRU, PROVIDER_HEADER, StoreResolver, outward, shortTag, text, withSlash } from './factory/shared';
import type { IGrants, TDatabaseGrant, TRequestStoreGrant, TSecretsGrant } from './factory/shared';
import { recordVariantExposure, variantAttrs, withPageVariants } from './factory/variantGate';
import type { IVariantVisit } from './factory/variantGate';
import { VariantPassportCodec } from './factory/variantPassport';
import { SiteKnowledge } from './factory/siteKnowledge';
import { LruCache } from './internal/lruCache';
import { draftConnectorsOf, parsePreviewOverride, PREVIEW_OVERRIDE_HEADER } from './previewOverride';
import { SITE_ICON_HEADER } from './seo';
import { ServerTiming, withServerTiming } from './serverTiming';
import { ACTION_ROUTE_PREFIX } from './siteComposition';
import { createStoreCapability, storeGrantFor } from './storeGrant';
import type { IRenderEnv, IResponseCache, IWorkerLoader } from './types';

export type { TRequestExecution, IRequestExecution, IExecutionTarget } from './factory/requestExecution';
export { DISABLED_DISTRIBUTIONS_HEADER, RETIRED_VERSIONS_HEADER, retiredVersionsOf } from './siteComposition';
export { DISABLED_EXTENSIONS_HEADER, disabledExtensionsOf, encodeDisabledExtensions } from './ssr/extensions';
export { selectExtensionPointCandidates } from './factory/extensionPointGate';
export type { IExtensionPointCandidate } from './factory/extensionPointGate';
export { CACHEABLE_ID_RE, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER, PRIVATE_PAGE_HEADER } from './factory/shared';
export type { TDatabaseGrant, TRequestStoreGrant, TSecretsGrant, TStoreView } from './factory/shared';
export type { IFactoryTelemetry };

const FAVICON_PATH = '/favicon.ico';

export class FactoryGate {
  private readonly loader: IWorkerLoader | null;

  private readonly defaultOrigin: string;

  private readonly explicitRegistry: readonly IStoreConnector[] | null;

  private readonly mosaicCache: IResponseCache | null;

  private readonly scope: string;

  private readonly actionGrants: readonly IStoreConnector[];

  private readonly fetchImpl: typeof fetch;

  private readonly knowledge: SiteKnowledge;

  private readonly lines: LineRunner;

  private readonly registry: Set<string>;

  private readonly engines = new LruCache<string, string>(ARTIFACT_LRU * 8);

  private readonly passports = new VariantPassportCodec();

  private readonly blocks = new BlockReader();

  constructor(
    ...args: [loader: IWorkerLoader | null, defaultOrigin: string, fetchImpl?: typeof fetch, explicitRegistry?: readonly IStoreConnector[] | null, mosaicCache?: IResponseCache | null, scope?: string, epochTtlMs?: number, actionGrants?: readonly IStoreConnector[]]
  ) {
    const [loader, defaultOrigin, fetchImpl, explicitRegistry = null, mosaicCache = null, scope = '', epochTtlMs = 0, actionGrants = []] = args;
    this.loader = loader;
    this.defaultOrigin = defaultOrigin;
    this.explicitRegistry = explicitRegistry;
    this.mosaicCache = mosaicCache;
    this.scope = scope;
    this.actionGrants = actionGrants;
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
      } catch {
        // fallback: malformed PROVIDERS env falls back to single-origin derivation
      }
    }
    return new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', undefined, registry.length ? registry : null, mosaicCache);
  }

  private deps(): IGateDeps {
    return {
      scope: this.scope,
      mosaicCache: this.mosaicCache,
      knowledge: this.knowledge,
      lines: this.lines,
      blocks: this.blocks,
      engines: this.engines,
    };
  }

  async fetch(
    ...args: [request: Request, env?: IRenderEnv, grant?: TRequestStoreGrant, waitUntil?: (work: Promise<unknown>) => void, secrets?: TSecretsGrant, actionGrants?: readonly IStoreConnector[], outbound?: unknown, database?: TDatabaseGrant, execution?: TRequestExecution, telemetry?: IFactoryTelemetry]
  ): Promise<Response> {
    const [request, env, grant, waitUntil, secrets, actionGrants, outbound, database, execution, telemetry] = args;
    const timing = new ServerTiming();
    const defaultStoreGrant: TRequestStoreGrant = (...grantArgs) => {
      const [g, asked, view, assets] = grantArgs;
      return createStoreCapability(storeGrantFor(g, asked, view, assets), this.fetchImpl);
    };
    const grants: IGrants = {
      viewKey: grant?.viewKey ?? null,
      store: grant ?? defaultStoreGrant,
      secrets: secrets ?? null,
      database: database ?? null,
      telemetry: createTelemetryGrant(telemetry),
      onWorkerDecision: telemetry?.onWorkerDecision,
      actions: actionGrants ?? this.actionGrants,
      actionsKey: actionGrants ? actionGrants.map((g) => g.name).sort().join(',') : null,
      outbound: outbound ?? null,
      callerOutbound: null,
    };
    const visit: IVariantVisit = { env };
    const rawAnswer = await this.serve({
      visit, request, grants, timing, waitUntil: waitUntil ?? ((work) => void work), execution, telemetry,
    });
    recordVariantExposure(visit, { telemetry, method: request.method, answer: rawAnswer });
    const enriched = await applyGateTelemetry(request, rawAnswer, telemetry);
    const answer = outward(enriched, visit.cookie);
    const bounded = withBoundedBrowserCaching(answer);
    if (bounded !== answer) {
      console.warn(`[mosetta factory gate] browser caching bounded for ${new URL(request.url).pathname}: ${answer.headers.get('cache-control') ?? answer.headers.get('expires') ?? `${answer.status} without Cache-Control`}`);
    }
    return withServerTiming(bounded, timing);
  }

  private async serve(ctx: {
    readonly visit?: IVariantVisit;
    readonly routedSite?: ISiteAsked;
    readonly request: Request;
    readonly grants: IGrants;
    readonly timing: ServerTiming;
    readonly waitUntil: (work: Promise<unknown>) => void;
    readonly execution?: TRequestExecution;
    readonly telemetry?: IFactoryTelemetry;
  }): Promise<Response> {
    const { request, grants, timing, waitUntil, execution, telemetry } = ctx;
    if (new URL(request.url).pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
    const site = ctx.routedSite ?? await this.siteAsked(request, timing, grants);
    if (site instanceof Response) return site;
    if (new URL(request.url).pathname === EXTENSION_POINT_PATH) {
      return serveExtensionPointInGate(this.deps(), {
        request,
        site,
        invoke: (actionRequest) => this.serve({ request: actionRequest, grants, timing, waitUntil, execution, telemetry }),
      });
    }
    const asked = await this.attachSiteIcon(request, site, timing);
    if (asked instanceof Response) return asked;
    let line = await this.lineFor({ request: asked, site, grants, timing });
    if (line instanceof Response) return line;
    const badJson = await guardActionJsonBody(asked, line);
    if (badJson) return badJson;
    if (execution && line.iso.cacheId.startsWith('sa:')) {
      return this.executeWithAdmission({ asked, site, line, grants, timing, waitUntil, execution, telemetry });
    }
    if (line.variantIds?.length && ctx.visit) {
      line = await withPageVariants(this.deps(), {
        request: asked, site, line, visit: ctx.visit, codec: this.passports,
        invoke: (request) => this.serve({ routedSite: site, request, grants, timing, waitUntil, execution, telemetry }),
      });
      // The vouched branches tag every event of this visit, the steps already included.
      const attrs = variantAttrs(ctx.visit);
      if (attrs) telemetry?.trace.enrich({ attrs });
    }
    return this.answer({ request: asked, site, line, grants, timing, waitUntil, telemetry });
  }

  private lineFor(ctx: { readonly request: Request; readonly site: ISiteAsked; readonly grants: IGrants; readonly timing: ServerTiming }): Promise<ILineChosen | Response> {
    return chooseLineFor(this.deps(), ctx);
  }

  private answer(ctx: {
    readonly request: Request;
    readonly site: ISiteAsked;
    readonly line: ILineChosen;
    readonly grants: IGrants;
    readonly timing: ServerTiming;
    readonly waitUntil: (work: Promise<unknown>) => void;
    readonly telemetry?: IFactoryTelemetry;
  }): Promise<Response> {
    return runAndCacheAnswer(this.deps(), ctx);
  }

  private async attachSiteIcon(request: Request, site: ISiteAsked, timing: ServerTiming): Promise<Request | Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(ACTION_ROUTE_PREFIX)) return request;
    const own = site.manifest !== undefined
      ? (site.manifest?.icon ?? null)
      : await timing.measure('icon', () => this.knowledge.siteIconFor({ manager: site.manager, selector: site.selector, generation: site.generation }));
    if (pathname === FAVICON_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      return serveFavicon(request, { knowledge: this.knowledge, manager: site.manager, selector: site.selector, own });
    }
    if (!own) return request;
    const headers = new Headers(request.headers);
    headers.set(SITE_ICON_HEADER, siteIconAddress(own.tag));
    return new Request(request, { headers });
  }

  private async executeWithAdmission(ctx: {
    readonly asked: Request;
    readonly site: ISiteAsked;
    readonly line: ILineChosen;
    readonly grants: IGrants;
    readonly timing: ServerTiming;
    readonly waitUntil: (work: Promise<unknown>) => void;
    readonly execution: TRequestExecution;
    readonly telemetry?: IFactoryTelemetry;
  }): Promise<Response> {
    const { asked, site, line, grants, timing, waitUntil, execution, telemetry } = ctx;
    const routedSource = line.iso.modules[ISOLATE_ENTRY_MODULE];
    if (!routedSource) return text(502, 'mosetta factory gate: action source is missing');
    const source = Object.freeze({ ...routedSource });
    const checkedLine: ILineChosen = { ...line, iso: { ...line.iso, modules: { ...line.iso.modules, [ISOLATE_ENTRY_MODULE]: source } } };
    const context = await timing.measure('admission', () => execution(asked, {
      moduleId: line.iso.cacheId.slice(3),
      source,
      sourceUrl: site.resolver.locate(source)?.url ?? null,
      endpoint: HostContextCodec.parseEndpoint(line.endpointWord),
      actionName: line.actionName ?? null,
      ...(line.actionCapabilities !== undefined ? { capabilities: line.actionCapabilities } : {}),
      ...(line.actionOptionalCapabilities?.length ? { optionalCapabilities: line.actionOptionalCapabilities } : {}),
      ...(line.actionCache ? { cache: line.actionCache } : {}),
      ...(line.actionRemote !== undefined ? { remote: line.actionRemote } : {}),
    }));
    if (context instanceof Response) return context;
    const effectiveLine: ILineChosen = context.stripBlock ? { ...checkedLine, block: null } : checkedLine;
    const answer = await this.answer({
      request: context.request, site, line: effectiveLine,
      grants: mergeActionExecutionGrants(grants, context, isServerCachedAction(effectiveLine)), timing, waitUntil, telemetry,
    });
    return applyAdmittedCacheControl(answer, context, {
      hasViewKey: Boolean(grants.viewKey),
      hasClientCache: Boolean(effectiveLine.actionCache?.client),
    });
  }

  private registryForOrigin(origin: string): readonly IStoreConnector[] {
    return this.explicitRegistry?.length && withSlash(origin) === withSlash(this.defaultOrigin)
      ? this.explicitRegistry
      : connectorsFromSingleOrigin(origin);
  }

  /** STAGE 1 — resolves the site's stores, preview draft overrides, code epoch, and content generation. */
  private async siteAsked(request: Request, timing: ServerTiming, grants: IGrants): Promise<ISiteAsked | Response> {
    const origin = request.headers.get(PROVIDER_HEADER) ?? this.defaultOrigin;
    if (!origin) return text(502, 'mosetta factory gate: no provider (header or DEFAULT_PROVIDER_ORIGIN)');
    if (!this.registry.has(withSlash(origin))) return text(403, `mosetta factory gate: bucket not served here (${origin})`);
    if (!this.loader) return text(501, 'mosetta factory gate: no Worker Loader binding (LOADER)');
    const baseRegistry = this.registryForOrigin(origin);
    const knownPalettes = new Set(baseRegistry.flatMap((p) => (p.source ? [p.source] : [])));
    const tab = parsePreviewOverride(request.headers.get(PREVIEW_OVERRIDE_HEADER), knownPalettes);
    const page = await this.knowledge.pageDraftOverridesOf(request, new FactoryContentStores({ registry: baseRegistry, fetchImpl: this.fetchImpl, grant: grants.store, request }));
    const override = page ? parsePreviewOverride([page, tab?.key].filter(Boolean).join(','), knownPalettes) : tab;
    const ownSources = tileHostsOf(baseRegistry);
    const registry = override ? [...baseRegistry, ...draftConnectorsOf(baseRegistry, override)] : baseRegistry;
    const manager = new FactoryContentStores({ registry, fetchImpl: this.fetchImpl, grant: grants.store, request });
    const sources = tileHostsOf(registry);
    const resolver = new StoreResolver(manager, storesFromSingleOrigin(origin), this.fetchImpl, sources[0] ?? PRIMARY_TILE_HOST);
    const selector = withSlash(origin);
    const needManifest = !new URL(request.url).pathname.startsWith(ACTION_ROUTE_PREFIX);
    const [epoch, content] = await Promise.all([
      timing.measure('epoch', () => this.knowledge.tileGenerationFor(manager, ownSources)),
      needManifest
        ? timing.measure('generation', () => this.knowledge.siteManifestFor({ manager, selector, useConditional: true }))
        : Promise.resolve({ generation: null, manifest: undefined }),
    ]);
    const generation = content.generation;
    timing.add('versions', 0, `code=${shortTag(epoch)} content=${generation ? shortTag(generation) : 'none'}`);
    return { selector, registry, manager, resolver, override, tab, epoch, generation, manifest: content.manifest };
  }
}
