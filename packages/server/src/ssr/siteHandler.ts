// Layer 2 site-line isolate handler invariants:
// - Isolate names intentionally exclude `contentGeneration`; generation arrives per request via
//   `x-mosetta-content-generation` (`CONTENT_GENERATION_HEADER`) so publishing never causes a cold start.
// - In-isolate memory stays bounded by two 8 MiB byte-budget LRUs: published revisions
//   (`PublishedBlueprintCache`) and expanded/composed pages (`SITE_PAGES_BUDGET_BYTES`).
// - Missing tile references return `409` + `x-mosetta-recompose-refs` (single replay `hop=1`), and
//   root SSR engine mismatches return `421` + `x-mosetta-site-engine` for one-shot engine handover.
import { enrichArticleLists } from '@mosetta/content/articleLists';
import { isEndpointDoc } from '@mosetta/content/endpoints';
import { languageOfPath } from '@mosetta/content/i18n-host';
import type { ILanguages } from '@mosetta/content/i18n';
import type { ISiteManifestRoute } from '@mosetta/content/manifest';
import { UnitExpander, UnitLoaders, withoutDistributions } from '@mosetta/content/units';
import type { IBlueprintNodeDoc, IUnitRef, IUnitSource } from '@mosetta/content/units';
import { CONTENT_GENERATION_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import { ConnectorHandle, parseStoreConnectors } from '@mosetta/stores';
import { ByteBudgetCache } from '../internal/lruCache';
import { PublishedBlueprintCache, PublishedBlueprints } from '../PagesRepository';
import { withOverrides } from '../previewOverride';
import { PatternRouter } from '../Router';
import { ssrFullIdOf } from '../router/closure';
import { GONE_HTML, publicOriginOf, robotsTxt, SEO_CACHE_CONTROL, sitemapXml } from '../seo';
import type { IBlueprint } from '../types';
import { alignLivePage, alignPage } from '../versionAlignment';
import type { IAlignedPage } from '../versionAlignment';
import { ClosureLinker, linkIdsOf } from './closureLinker';
import { resolveSlotExtensions } from './extensions';
import { readPreviewDocument, renderPreviewDocument } from './previewLoader';
import { pageOrigin, previewOrigin, renderLiveDocument, variantsOf } from './shellHtml';
import type { ILineTileDescriptor, ILinkedClosure, ISiteLineEnv, ISsrBinding } from './types';

const SITE_PAGES_BUDGET_BYTES = 8 * 1024 * 1024;

interface ISiteRenderContext {
  readonly request: Request;
  readonly env: ISiteLineEnv;
  readonly base: string;
  readonly descriptor: ILineTileDescriptor;
  readonly composed: ReadonlySet<string>;
  readonly replayed: boolean;
  readonly engine: string | null;
  readonly handedOver: boolean;
}

/**
 * Stateful isolate handler for `SITE: true` lines: caches published content and expanded pages
 * across requests for a vouched generation, routes pages, answers SEO files, and negotiates
 * engine hand-overs and recomposition-by-reference.
 */
export class SiteRequestHandler {
  private readonly siteContent = new PublishedBlueprintCache();

  private readonly siteLinkers = new Map<string, ClosureLinker>();

  private readonly sitePages = new ByteBudgetCache<string, IBlueprint>(SITE_PAGES_BUDGET_BYTES);

  private sitePagesRound = 0;

  private readonly siteRouter = new PatternRouter();

  private sitePrefabs: ((unit: IUnitRef) => Promise<IUnitSource | null>) | null = null;

  constructor(private readonly binding: ISsrBinding) {}

  async handle(request: Request, env: ISiteLineEnv, meta: { readonly base: string; readonly descriptor: ILineTileDescriptor }): Promise<Response> {
    const contentProvider = parseStoreConnectors([env.CONTENT_PROVIDER], env as unknown as Record<string, unknown>)[0];
    if (!contentProvider) return new Response('site: CONTENT_PROVIDER is not configured', { status: 500 });
    const ctx: ISiteRenderContext = {
      request,
      env,
      base: meta.base,
      descriptor: meta.descriptor,
      composed: new Set(Array.isArray(env.COMPOSED) ? env.COMPOSED : []),
      replayed: request.headers.has(RECOMPOSED_HEADER),
      engine: typeof env.SITE_ENGINE === 'string' ? env.SITE_ENGINE : null,
      handedOver: request.headers.has(SITE_ENGINE_HEADER),
    };
    if (env.PREVIEW === true) return this.handlePreview(ctx, new ConnectorHandle(contentProvider));
    return this.handleLive(ctx, contentProvider);
  }

  private async handlePreview(ctx: ISiteRenderContext, content: ConnectorHandle): Promise<Response> {
    const preview = await readPreviewDocument({
      request: ctx.request, env: ctx.env, content,
      catalog: ctx.descriptor.catalog, base: ctx.base, baseOfNamespace: ctx.descriptor.baseOfNamespace,
    });
    if (preview instanceof Response) return preview;
    const aligned = alignPage(withOverrides(preview.doc, ctx.env.OVERRIDES), ctx.descriptor.catalog, ctx.descriptor.graph);
    const view = this.withResolvedExtensions(aligned, ctx);
    const handOver = this.checkOtherEngine(view.doc, ctx);
    if (handOver) return handOver;
    const linked = this.prepareLinker(view, ctx);
    if (linked instanceof Response) return linked;
    const token = new URL(ctx.request.url).searchParams.get('previewToken');
    return renderPreviewDocument({
      binding: this.binding, request: ctx.request, env: ctx.env, base: ctx.base,
      tileHostBases: ctx.descriptor.tileHostBases, view, route: preview.route, languages: preview.languages,
      origin: token ? previewOrigin(token, ctx.env.LOOK) : null, link: linked.link,
    });
  }

  private async handleLive(ctx: ISiteRenderContext, contentProvider: ReturnType<typeof parseStoreConnectors>[number]): Promise<Response> {
    const generation = ctx.request.headers.get(CONTENT_GENERATION_HEADER);
    const repo = new PublishedBlueprints({ providers: [contentProvider], cache: this.siteContent });
    if (generation !== null) {
      if (repo.vouch(generation)) this.forgetSitePages();
    } else {
      await repo.refresh();
    }
    const url = new URL(ctx.request.url);
    const reading = ctx.request.method === 'GET' || ctx.request.method === 'HEAD';
    if (reading && url.pathname === '/robots.txt') {
      return new Response(robotsTxt(publicOriginOf(ctx.request)), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL } });
    }
    const [languages, routes] = await Promise.all([repo.languages(), repo.routes()]);
    if (reading && url.pathname === '/sitemap.xml') {
      return this.renderSitemap(ctx.request, repo, { routes, languages });
    }
    const routeUrl = new URL(url);
    routeUrl.pathname = languageOfPath(url.pathname, languages).pathname;
    const resolved = this.siteRouter.resolve(routes, routeUrl);
    if (!resolved) return this.notFoundOrGone(repo, routeUrl);
    const page = await this.loadSitePage(repo, ctx, { name: resolved.route.name, rev: resolved.route.rev, vouched: generation !== null });
    if (!page) return new Response(`site: page ${resolved.route.name}/${resolved.route.rev} not found`, { status: 404 });
    const aligned = alignLivePage(withOverrides(page, ctx.env.OVERRIDES), ctx.descriptor.catalog, { graph: ctx.descriptor.graph, variants: variantsOf(ctx.request) });
    const view = this.withResolvedExtensions(aligned, ctx);
    const handOver = this.checkOtherEngine(view.doc, ctx);
    if (handOver) return handOver;
    const linked = this.prepareLinker(view, ctx);
    if (linked instanceof Response) return linked;
    return renderLiveDocument({
      binding: this.binding, request: ctx.request, env: ctx.env, base: ctx.base,
      tileHostBases: ctx.descriptor.tileHostBases, view, languages, link: linked.link,
      partial: linked.partial, origin: pageOrigin(resolved.route.name, ctx.env.LOOK),
    });
  }

  private async renderSitemap(
    request: Request,
    repo: PublishedBlueprints,
    input: { readonly routes: readonly ISiteManifestRoute[]; readonly languages: ILanguages },
  ): Promise<Response> {
    const pages = await repo.sitemapPages(input.routes);
    return new Response(sitemapXml(publicOriginOf(request), pages, input.languages), {
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL },
    });
  }

  private async notFoundOrGone(repo: PublishedBlueprints, routeUrl: URL): Promise<Response> {
    const gone = await repo.gone();
    const wasHere = gone.length > 0 && this.siteRouter.resolve(gone.map((pattern) => ({ pattern, name: 'gone', rev: 1 })), routeUrl);
    if (wasHere) {
      return new Response(GONE_HTML, { status: 410, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL } });
    }
    return new Response('site: no page at this address', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  private withResolvedExtensions(view: IAlignedPage<IBlueprint>, ctx: ISiteRenderContext): IAlignedPage<IBlueprint> {
    const extensions = resolveSlotExtensions({
      doc: view.doc,
      catalog: view.catalog,
      disabledDistributions: ctx.env.DISABLED_NAMESPACES,
      disabledExtensions: ctx.env.DISABLED_EXTENSIONS,
      overrides: ctx.env.OVERRIDES,
    });
    if (!Object.keys(extensions).length) return view;
    // Re-align with extensions attached on a shallow clone so shared `@mosetta/*` versions align across guest tiles too, without mutating stored page JSON.
    const enriched = { ...view.doc, extensions } as IBlueprint;
    return alignPage(enriched, ctx.descriptor.catalog, ctx.descriptor.graph);
  }

  private checkOtherEngine(doc: IBlueprint, ctx: ISiteRenderContext): Response | null {
    const wanted = ssrFullIdOf((doc as { reference?: unknown }).reference);
    if (!ctx.engine || !wanted || wanted === ctx.engine || ctx.replayed || ctx.handedOver) return null;
    return new Response(null, { status: 421, headers: { [SITE_ENGINE_HEADER]: wanted } });
  }

  private prepareLinker(
    view: IAlignedPage<IBlueprint>,
    ctx: ISiteRenderContext,
  ): Response | { readonly link: (ids: readonly string[]) => Promise<ILinkedClosure>; readonly partial: boolean } {
    const wanted = linkIdsOf(view);
    const missing = wanted.filter((id) => !ctx.composed.has(id) && ctx.descriptor.catalog[id] !== undefined);
    if (missing.length && !ctx.replayed) {
      return new Response(JSON.stringify({ ids: missing }), {
        status: 409,
        headers: { 'content-type': 'application/json; charset=utf-8', [RECOMPOSE_REFS_HEADER]: '1' },
      });
    }
    const linkable = wanted.filter((id) => ctx.composed.has(id));
    const meta = view.doc as { settings?: { versions?: unknown }; reference?: unknown };
    const policy = JSON.stringify(meta.settings?.versions ?? null);
    let linker = this.siteLinkers.get(policy);
    if (!linker) {
      linker = new ClosureLinker({ binding: this.binding, base: ctx.base, versions: meta.settings?.versions, baseOf: ctx.descriptor.baseOf });
      this.siteLinkers.set(policy, linker);
    }
    const chosen = linker;
    return { link: () => chosen.link(linkable, meta.reference), partial: missing.length > 0 };
  }

  private loadSitePage(
    repo: PublishedBlueprints,
    ctx: ISiteRenderContext,
    target: { readonly name: string; readonly rev: number; readonly vouched: boolean },
  ): Promise<IBlueprint | null> {
    const key = `${target.name}@${target.rev}`;
    const kept = target.vouched ? this.sitePages.get(key) : undefined;
    if (kept) return Promise.resolve(kept);
    const disabled = ctx.env.DISABLED_NAMESPACES ?? [];
    const made = (async (): Promise<IBlueprint | null> => {
      const stored = await repo.doc(target.name, target.rev);
      if (!stored || isEndpointDoc(stored)) return null;
      const namespace = await repo.namespace();
      this.sitePrefabs ??= UnitLoaders.fromDistribution((ns) => ctx.descriptor.baseOfNamespace(ns) ?? ctx.base);
      const library = this.sitePrefabs;
      const expanded = await UnitExpander.expand(stored as unknown as IBlueprintNodeDoc, (unit) => (unit.namespace === namespace ? repo.prefab(unit.name) : library(unit)));
      return await enrichArticleLists(withoutDistributions(expanded.doc, disabled), repo) as unknown as IBlueprint;
    })();
    if (target.vouched) {
      const round = this.sitePagesRound;
      void made.then((page) => {
        if (!page || round !== this.sitePagesRound || this.sitePages.has(key)) return;
        this.sitePages.set(key, page, repo.sizeOf(target.name, target.rev) ?? 0);
      }, () => undefined);
    }
    return made;
  }

  private forgetSitePages(): void {
    this.sitePages.clear();
    this.sitePagesRound += 1;
  }
}
