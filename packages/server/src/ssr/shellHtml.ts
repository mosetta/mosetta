// Layer 2 SSR shell rendering invariants:
// - SSR is an optimization and never 500s: link/render errors or timeouts degrade to the client boot
//   shell and stamp `x-mosetta-degraded: 1` (`DEGRADED_HEADER`), which edge caches MUST never store.
// - Dynamic `<head>` emission waits for `waitHead()` / React `allReady` settlement (bounded by
//   `RENDER_TIMEOUT_MS` + `HARD_DEADLINE_MS`) before flushing the document head and boot tail.
// - Client hydration is gated strictly on `envelope.ssrRendered` stamped into `#pageContent`.
import { languageOfPath, metaInLanguage } from '@mosetta/content/i18n-host';
import type { ILanguages } from '@mosetta/content/i18n';
import type { IPageMeta } from '@mosetta/content/articleLists';
import { AppError } from '@mosetta/core';
import { DOCUMENT_QUERY_PARAM } from '@mosetta/core/internal';
import type { IRouteMatch } from '@mosetta/core';
import { DEGRADED_HEADER } from '@mosetta/router/core';
import type { TPageVariants } from '@mosetta/runtime/variants';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { RequestTrace, TelemetrySanitizer, TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry-core';
import { SsrTimeoutError } from '../errors';
import { VARIANTS_HEADER } from '../factory/boundaryHeaders';
import { MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER } from '../factory/shared';
import { safeScriptJson } from '../internal/httpHelpers';
import type { TOverrides } from '../previewOverride';
import { matchPattern, parsePattern } from '../Router';
import { bootUrl, collectBrowserBoot, mosaicTileSlice } from '../scriptEntries';
import type { IBrowserBoot, TTileDescriptors } from '../scriptEntries';
import { publicOriginOf, seoHeadTags, siteIconOf } from '../seo';
import type { IBlueprint } from '../types';
import type { IAlignedPage } from '../versionAlignment';
import { linkIdsOf } from './closureLinker';
import { HeadChannel } from './headChannel';
import { withShippedSettings } from './shipped';
import type { ILinkedClosure, IShellChannel, IShellOptions, ISiteLineEnv, ISsrBinding, TMosaicEnvelope } from './types';

const RENDER_TIMEOUT_MS = 10_000;
const ABORT_DELAY_MS = 100;
const HARD_DEADLINE_MS = RENDER_TIMEOUT_MS + ABORT_DELAY_MS + 5_000;

let warnedNoBoot = false;

// The gate vouches for a canonical list of qualified id=branch pairs. The same small map
// travels with both HTML and the SPA document so hydration never has to resolve it again.
export function variantsOf(request: Request): TPageVariants | undefined {
  const raw = request.headers.get(VARIANTS_HEADER);
  return raw ? Object.fromEntries(raw.split(',').map((pair): [string, string] => {
    const [id, branch] = pair.split('=');
    return [id, branch];
  })) : undefined;
}

export function providersOf(tileHostBases: Readonly<Record<string, string>>): { providers?: Readonly<Record<string, string>> } {
  return Object.keys(tileHostBases).length ? { providers: tileHostBases } : {};
}

export function lookOf(env: ISiteLineEnv | undefined): { overrides?: TOverrides } {
  return env?.OVERRIDES && Object.keys(env.OVERRIDES).length ? { overrides: env.OVERRIDES } : {};
}

export function pageOrigin(name: string, look?: string): string {
  return new URLSearchParams({ page: name, ...(look ? { look } : {}) }).toString();
}

export function previewOrigin(token: string, look?: string): string {
  return new URLSearchParams({ preview: token, ...(look ? { look } : {}) }).toString();
}

/** Matches the incoming request URL against the page pattern after stripping any language prefix. */
export function routeOf(pattern: unknown, url: URL, languages: ILanguages): IRouteMatch {
  const { lang, pathname } = languageOfPath(url.pathname, languages);
  const target = new URL(url);
  target.pathname = pathname;
  let match: IRouteMatch | null = null;
  try {
    match = typeof pattern === 'string' ? matchPattern(parsePattern(pattern), target) : null;
  } catch {
    // safe: a malformed route pattern matches nothing while still preserving the detected language
  }
  const search: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    if (key !== 'previewToken' && key !== 'editorBridge' && key !== DOCUMENT_QUERY_PARAM) search[key] = value;
  });
  return {
    ...(match ?? { pattern: typeof pattern === 'string' ? pattern : '', params: {}, query: {} }),
    lang,
    addressing: { scheme: 'prefix', languages: [...languages.languages], defaultLanguage: languages.defaultLanguage },
    path: pathname,
    search,
  };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Builds the `#pageContent` script, loader script, and `mosetta-module` boot tags appended to `<body>`. */
export function bootTailHtml(envelope: TMosaicEnvelope, boot: IBrowserBoot): string {
  const base = envelope.hostBase;
  const tags = [`<script id="pageContent" type="application/json">${safeScriptJson(envelope)}</script>`];
  if (boot.loaderPath) {
    tags.push(`<script src="${escapeAttr(bootUrl(base, boot.loaderPath))}" crossorigin="anonymous"></script>`);
    for (const link of boot.entryLinks) {
      const sri = link.integrity ? ` integrity="${escapeAttr(link.integrity)}" crossorigin="anonymous"` : '';
      tags.push(`<script type="mosetta-module" src="${escapeAttr(bootUrl(base, link.path))}"${sri}></script>`);
    }
  }
  return tags.join('');
}

/** Prepends the protocol doctype and injects the finalized boot tail before `</body>`. */
export async function withBootTail(stream: ReadableStream, tail: () => string): Promise<string> {
  const html = `<!doctype html>${(await new Response(stream).text()).replace(/^\s*<!doctype[^>]*>/i, '')}`;
  const at = html.lastIndexOf('</body>');
  return at === -1 ? html + tail() : html.slice(0, at) + tail() + html.slice(at);
}

/** Collects browser boot links and envelope catalog slice for an aligned page, warning once if bootless. */
export function collectPageBoot(view: IAlignedPage<IBlueprint>, tileHostBases: Readonly<Record<string, string>>): { boot: IBrowserBoot; slice: TTileDescriptors } {
  const boot = collectBrowserBoot(view.doc, view.catalog, tileHostBases);
  if (!boot.scriptEntries && !warnedNoBoot) {
    warnedNoBoot = true;
    console.warn('[mosetta ssr] page root has no script facet — the page ships without boot scripts and will not hydrate');
  }
  return { boot, slice: mosaicTileSlice(view.doc, view.catalog) };
}

/** Renders an HTML shell response through the binding, enforcing timeout abort and hard deadline. */
export async function renderShellDocument(binding: ISsrBinding, request: Request, options: IShellOptions): Promise<Response> {
  const channel = new HeadChannel(RENDER_TIMEOUT_MS);
  for (const t of options.seo ?? []) channel.addToHead(t.key, t.tag, t.attributes);
  let degraded = options.degraded;
  let traceId = request.headers.get(TRACE_ID_HEADER)?.trim();
  const shellChannel: IShellChannel = {
    holder: options.holder,
    addToHead: channel.addToHead.bind(channel),
    beginAction: channel.beginAction.bind(channel),
    completeAction: channel.completeAction.bind(channel),
    shipSettings: channel.shipSettings.bind(channel),
    requestOrigin: new URL(request.url).origin,
  };
  const abort = new AbortController();
  void channel.waitSettled().then(() => {
    if (channel.forced) setTimeout(() => abort.abort(new SsrTimeoutError('mosetta ssr render timeout')), ABORT_DELAY_MS);
  });
  const produce = binding.renderShell({
    envelope: options.envelope,
    preview: options.preview,
    boot: options.boot,
    app: options.app,
    channel: shellChannel,
    onError(error, tile) {
      degraded = true;
      traceId ||= TraceIdGenerator.newTraceId();
      const failure = AppError.isAnyAppError(error) ? error : undefined;
      const reference = failure?.details?.reference;
      console.error('[mosetta ssr] render error', {
        traceId,
        tile: typeof reference === 'string' ? reference : tile ?? options.envelope.reference,
        appErrorType: failure?.appErrorType,
        ...TelemetrySanitizer.extractErrorInfo(failure?.parentError ?? error),
      });
    },
    waitHead: () => channel.waitSettled(),
    headTags: () => channel.entries(),
    signal: abort.signal,
  });
  let hardTimer: ReturnType<typeof setTimeout>;
  const hardDeadline = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => reject(new SsrTimeoutError('mosetta ssr render deadline')), HARD_DEADLINE_MS);
  });
  try {
    const stream = await Promise.race([produce, hardDeadline]);
    const html = await withBootTail(stream, () => bootTailHtml(withShippedSettings(options.envelope, channel.shipped()), options.boot));
    const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
    if (degraded || channel.forced) {
      headers.set(DEGRADED_HEADER, '1');
      headers.set('cache-control', 'no-store');
    }
    if (options.matchedRoute) headers.set(MATCHED_ROUTE_HEADER, options.matchedRoute);
    if (options.matchedPage) headers.set(MATCHED_PAGE_HEADER, options.matchedPage);
    if (traceId) headers.set(TRACE_ID_HEADER, traceId);
    return new Response(html, { headers });
  } finally {
    clearTimeout(hardTimer!);
    produce.catch(() => undefined);
  }
}

function tracePageId(page: IBlueprint): string {
  if (typeof page.name === 'string' && page.name) return page.name;
  return typeof page.id === 'string' && /^[\x21-\x7e]{1,128}$/.test(page.id) ? page.id : '';
}

function emitSsrDegradedTelemetry(options: {
  readonly env: ISiteLineEnv | undefined;
  readonly request: Request;
  readonly page: IBlueprint;
  readonly caught: unknown;
}): void {
  const { env, request, page, caught } = options;
  if (!env?.TELEMETRY) return;
  const url = new URL(request.url);
  const ref = parseBlueprintRef(typeof page.reference === 'string' ? page.reference : '');
  const trace = new RequestTrace({
    traceId: request.headers.get(TRACE_ID_HEADER)?.trim() || undefined,
    stage: 'ssr',
    host: url.host,
    route: typeof page.pattern === 'string' ? page.pattern : url.pathname,
    pageId: tracePageId(page),
    path: url.pathname,
    tile: { brand: ref?.pkg, name: ref?.tile, version: ref?.version, side: 'ssr' },
  });
  trace.error('ssr.error', 'ssr', caught, { degraded: true });
  void Promise.resolve(env.TELEMETRY.emit(trace.toEvents())).catch(() => {
    console.warn('[mosetta ssr] failed to deliver ssr.error telemetry event');
  });
}

/** Renders a live page (HTML or JSON document mode), degrading to an empty shell on SSR errors. */
export async function renderLiveDocument(options: {
  readonly binding: ISsrBinding;
  readonly request: Request;
  readonly env: ISiteLineEnv | undefined;
  readonly base: string;
  readonly tileHostBases: Readonly<Record<string, string>>;
  readonly view: IAlignedPage<IBlueprint>;
  readonly languages: ILanguages;
  readonly link: (ids: readonly string[]) => Promise<ILinkedClosure>;
  readonly partial?: boolean;
  readonly origin?: string | null;
}): Promise<Response> {
  const { binding, request, env, base, tileHostBases, view, languages, link, partial = false, origin = null } = options;
  const page = view.doc;
  const { boot, slice } = collectPageBoot(view, tileHostBases);
  const url = new URL(request.url);
  const route = routeOf(page.pattern, url, languages);
  const lang = route.lang ?? languages.defaultLanguage;
  const meta = metaInLanguage((page as { meta?: IPageMeta }).meta, lang);
  const seo = seoHeadTags({
    publicOrigin: publicOriginOf(request),
    pathname: languageOfPath(url.pathname, languages).pathname,
    lang,
    languages,
    meta,
    preview: false,
    icon: siteIconOf(request),
  });
  const shellOf = (ssrRendered: boolean): IShellOptions => ({
    envelope: { ...page, meta, route, hostBase: base, ...providersOf(tileHostBases), ssrRendered, catalog: slice, ...(origin ? { origin } : {}), ...lookOf(env) },
    preview: false,
    matchedRoute: typeof page.pattern === 'string' ? page.pattern : '',
    matchedPage: tracePageId(page),
    seo,
    boot,
    app: null,
  });
  if (url.searchParams.has(DOCUMENT_QUERY_PARAM)) {
    return new Response(JSON.stringify({ ...shellOf(false).envelope, head: seo }), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-mosetta-document': '1' },
    });
  }
  const linkIds = linkIdsOf(view);
  if (!linkIds.length) return renderShellDocument(binding, request, shellOf(false));
  try {
    const closure = await link(linkIds);
    return await renderShellDocument(binding, request, {
      ...shellOf(closure.app !== null),
      ...closure,
      degraded: partial || closure.app === null,
    });
  } catch (caught) {
    // fallback: SSR is an optimization — linking or rendering failures degrade to the client shell
    console.error('[mosetta ssr] server render failed — degrading to the shell:', caught);
    emitSsrDegradedTelemetry({ env, request, page, caught });
    return renderShellDocument(binding, request, { ...shellOf(false), degraded: true });
  }
}
