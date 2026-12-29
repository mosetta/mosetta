import { CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { BLOCK_HEADER, ENDPOINT_HEADER, HostContextCodec } from '@mosetta/server-action/core';
import { TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { PUBLIC_ORIGIN_HEADER, SITE_ICON_HEADER } from '../seo';
import type { ServerTiming } from '../serverTiming';
import { CACHE_KEY_PARAM, disabledDistributionsOf } from '../siteComposition';
import { disabledExtensionsOf } from '../ssr/extensions';
import type { IResponseCache } from '../types';
import { actionInwardHeaders, finalizeActionAnswer, resolveActionCacheKey } from './actionCache';
import { etagMatches, guardSiteRedirectResponse, isHtmlOrDocument, markPrivateNoStoreResponse, notModifiedResponse, privateSiteInwardHeaders, publicSiteInwardHeaders, sharedFreshness, weakEtagOf } from './cachePolicy';
import { VARIANTS_HEADER, VARIANTS_PREVIEW_HEADER } from './boundaryHeaders';
import { buildSiteLine } from './gateRouting';
import type { IGateDeps, ILineChosen, ISiteAsked } from './gateRouting';
import type { IFactoryTelemetry } from './gateTelemetry';
import { BLOCK_WORD_MAX, CACHEABLE_ID_RE, RENDER_CONTROL_HEADER, asServed, handOverRecord, iconTagOf, isEngineId, isSiteIsolate, resolvePrivateGrants, text } from './shared';
import type { IGrants } from './shared';

interface IAnswerContext {
  readonly request: Request;
  readonly site: ISiteAsked;
  readonly line: ILineChosen;
  readonly grants: IGrants;
  readonly timing: ServerTiming;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly telemetry?: IFactoryTelemetry;
}

interface IExecutionState {
  iso: ILineInstruction;
  engine: string | null;
  cacheKey: Request | null;
  etagSeed: string | null;
}

interface IKeyInputs {
  readonly method: string;
  readonly address: URL;
  readonly iso: ILineInstruction;
  readonly epoch: string;
  readonly content: string | null;
}

function buildCanonicalKeyUrl(options: IKeyInputs): string | null {
  if (options.method !== 'GET' || !CACHEABLE_ID_RE.test(options.iso.cacheId)) return null;
  const url = new URL(options.address);
  url.searchParams.set(CACHE_KEY_PARAM, `${options.iso.cacheId}@${options.epoch}${options.content ? `@${options.content}` : ''}@http2`);
  return url.toString();
}

function buildCacheKey(cache: IResponseCache | null, keyUrl: string | null): Request | null {
  return cache && keyUrl ? new Request(keyUrl, { method: 'GET' }) : null;
}

function setVariantHeaders(headers: Headers, line: ILineChosen): void {
  if (line.variants) headers.set(VARIANTS_HEADER, line.variants);
  if (line.variantPreview) headers.set(VARIANTS_PREVIEW_HEADER, '1');
}

function createReplayBuilder(ctx: {
  readonly request: Request;
  readonly line: ILineChosen;
  readonly body: string | ArrayBuffer | null;
  readonly blockWord: string | null;
  readonly currentIso: () => ILineInstruction;
  readonly telemetry?: IFactoryTelemetry;
}): (flags: { recomposed?: boolean; engine?: string | null }) => Request {
  const method = ctx.line.call?.method ?? ctx.request.method;
  return (flags) => {
    const siteIso = isSiteIsolate(ctx.currentIso());
    const headers = siteIso
      ? (ctx.line.isPrivate ? privateSiteInwardHeaders(ctx.request.headers) : publicSiteInwardHeaders(ctx.request.headers))
      : actionInwardHeaders(ctx.line, ctx.request.headers);
    if (siteIso) setVariantHeaders(headers, ctx.line);
    if (flags.recomposed) headers.set(RECOMPOSED_HEADER, '1');
    if (flags.engine) headers.set(SITE_ENGINE_HEADER, flags.engine);
    if (ctx.line.vouched) headers.set(CONTENT_GENERATION_HEADER, ctx.line.vouched);
    if (ctx.blockWord) headers.set(BLOCK_HEADER, ctx.blockWord);
    if (ctx.line.endpointWord) headers.set(ENDPOINT_HEADER, ctx.line.endpointWord);
    if (ctx.telemetry?.trace.traceId) headers.set(TRACE_ID_HEADER, ctx.telemetry.trace.traceId);
    if (ctx.line.call?.body) headers.set('content-type', 'application/json');
    return new Request(ctx.line.call?.url ?? ctx.line.url.toString(), { method, headers, body: ctx.body, signal: ctx.request.signal });
  };
}

function encodeBoundedBlock(line: ILineChosen): string | null {
  const word = line.block ? HostContextCodec.encodeBlock(line.block) : null;
  if (word && word.length > BLOCK_WORD_MAX) {
    console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${word.length} bytes) — the action is told of no block`);
    return null;
  }
  return word;
}

function contentTagFor(request: Request, line: ILineChosen, generation: string | null): string | null {
  if (!generation) return null;
  const icon = request.headers.get(SITE_ICON_HEADER);
  const publicOrigin = request.headers.get(PUBLIC_ORIGIN_HEADER)?.replace(/\/+$/, '') ?? '';
  let tag = icon ? `${generation}@${iconTagOf(icon)}` : generation;
  if (publicOrigin && publicOrigin !== line.url.origin) tag = `${tag}@o${iconTagOf(publicOrigin)}`;
  return line.variants ? tag + '@variants:' + line.variants : tag;
}

async function matchEdgeCache(
  deps: IGateDeps,
  timing: ServerTiming,
  options: { readonly key: Request | null; readonly ifNoneMatch: string | null },
): Promise<Response | null> {
  if (!options.key) return null;
  const cache = deps.mosaicCache!;
  const lookup = options.ifNoneMatch && cache.matchConditional
    ? () => cache.matchConditional!(options.key!, options.ifNoneMatch!).catch(() => undefined)
    : () => cache.match(options.key!).catch(() => undefined);
  return (await timing.measure('cache', lookup)) ?? null;
}

async function finalizeCacheHit(
  cached: Response,
  ctx: IAnswerContext,
  ifNoneMatch: string | null,
): Promise<Response> {
  if (cached.status === 304) {
    ctx.telemetry?.trace.step('cache.hit', 'edge', { statusCode: 304 });
    return asServed(cached);
  }
  const served = asServed(cached);
  if (ifNoneMatch && etagMatches(ifNoneMatch, served.headers.get('etag'))) {
    await served.body?.cancel();
    ctx.telemetry?.trace.step('cache.hit', 'edge', { statusCode: 304 });
    return notModifiedResponse(served.headers);
  }
  ctx.telemetry?.trace.step('cache.hit', 'edge', { statusCode: served.status });
  return served;
}

async function switchToEngine(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: {
    readonly next: string;
    readonly state: IExecutionState;
    readonly keysOf: (target: ILineInstruction) => { readonly cacheKey: Request | null; readonly etagSeed: string | null };
    readonly ifNoneMatch: string | null;
  },
): Promise<Response | null> {
  if (!isEngineId(options.next)) return text(502, `mosetta factory gate: bad engine hand-over (${options.next})`);
  if (!ctx.site.override) deps.engines.set(ctx.line.address, options.next);
  const readAlready = ctx.site.manifest !== undefined ? (ctx.site.manifest ? ctx.site.manifest.roots : null) : undefined;
  const handed = await buildSiteLine(deps, {
    site: ctx.site,
    preview: ctx.line.preview,
    engine: options.next,
    url: ctx.line.url,
    disabled: disabledDistributionsOf(ctx.request.headers),
    disabledExtensions: disabledExtensionsOf(ctx.request.headers),
    readAlready,
  });
  if (handed instanceof Response) return handed;
  options.state.iso = handed.iso;
  options.state.engine = options.next;
  const nextKeys = options.keysOf(handed.iso);
  options.state.cacheKey = nextKeys.cacheKey;
  options.state.etagSeed = nextKeys.etagSeed;
  const found = await matchEdgeCache(deps, ctx.timing, { key: options.state.cacheKey, ifNoneMatch: options.ifNoneMatch });
  return found && !found.headers.has(SITE_ENGINE_HEADER) ? finalizeCacheHit(found, ctx, options.ifNoneMatch) : null;
}

async function tryServeFromEdgeCache(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: {
    readonly state: IExecutionState;
    readonly keysOf: (target: ILineInstruction) => { readonly cacheKey: Request | null; readonly etagSeed: string | null };
    readonly ifNoneMatch: string | null;
  },
): Promise<Response | null> {
  const cached = await matchEdgeCache(deps, ctx.timing, { key: options.state.cacheKey, ifNoneMatch: options.ifNoneMatch });
  if (!cached) return null;
  const word = cached.headers.get(SITE_ENGINE_HEADER);
  if (word === null) return finalizeCacheHit(cached, ctx, options.ifNoneMatch);
  await cached.text();
  return switchToEngine(deps, ctx, { next: word, state: options.state, keysOf: options.keysOf, ifNoneMatch: options.ifNoneMatch });
}

async function runWithEngineHandOver(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: {
    readonly state: IExecutionState;
    readonly keysOf: (target: ILineInstruction) => { readonly cacheKey: Request | null; readonly etagSeed: string | null };
    readonly replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request;
    readonly ifNoneMatch: string | null;
  },
): Promise<{ readonly response: Response; readonly fromCache: boolean }> {
  const { site, grants, timing, waitUntil } = ctx;
  const { state, keysOf, replay, ifNoneMatch } = options;
  const invoke = (flags: { readonly engine?: string | null }) => deps.lines.runLearning({
    iso: state.iso, actionBundle: ctx.line.actionBundle ?? null, replay, flags, resolver: site.resolver, selector: site.selector,
    variantKey: ctx.line.variantIds?.length ? JSON.stringify([site.generation, ctx.line.url.pathname, ctx.line.variants]) : undefined,
    epoch: site.epoch, registry: site.registry, grants, timing, look: site.override?.key ?? null,
    disabled: ctx.line.disabled, manager: site.manager, override: site.override,
    ...(ctx.line.runtimeTarget ? { runtimeTarget: ctx.line.runtimeTarget } : {}),
  });
  const first = await invoke(state.engine ? { engine: state.engine } : {});
  if (state.engine !== null || !isSiteIsolate(state.iso) || !first.headers.has(SITE_ENGINE_HEADER)) {
    return { response: first, fromCache: false };
  }
  const word = first.headers.get(SITE_ENGINE_HEADER) ?? '';
  await first.body?.cancel();
  if (state.cacheKey && isEngineId(word)) waitUntil(deps.mosaicCache!.put(state.cacheKey, handOverRecord(word)).catch(() => undefined));
  const moved = await switchToEngine(deps, ctx, { next: word, state, keysOf, ifNoneMatch });
  if (moved) return { response: moved, fromCache: true };
  const second = await invoke({ engine: state.engine });
  const final = second.headers.has(SITE_ENGINE_HEADER) ? text(502, 'mosetta factory gate: engine hand-over limit (1) exceeded') : second;
  return { response: final, fromCache: false };
}

function storeRenderedInCache(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: { readonly cacheKey: Request | null; readonly answer: Response; readonly headers: Headers; readonly ttl: number },
): void {
  if (!options.cacheKey) return;
  const stored = new Response(options.answer.clone().body, {
    status: options.answer.status,
    statusText: options.answer.statusText,
    headers: options.headers,
  });
  stored.headers.delete('vary');
  stored.headers.delete(TRACE_ID_HEADER);
  stored.headers.set(RENDER_CONTROL_HEADER, options.headers.get('cache-control') ?? '');
  stored.headers.set('Cache-Control', `public, max-age=${Math.floor(options.ttl)}`);
  ctx.waitUntil(deps.mosaicCache!.put(options.cacheKey, stored).catch(() => undefined));
}

function browserCacheControl(line: ILineChosen): string {
  // Intermediaries that rewrite HTML can discard the assignment-specific validator.
  return line.variantIds?.length ? 'private, no-cache, no-transform' : 'private, no-cache';
}

async function finalizeRenderedAnswer(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: { readonly state: IExecutionState; readonly answer: Response; readonly ifNoneMatch: string | null; readonly mayShareAction: boolean },
): Promise<Response> {
  const { state, ifNoneMatch, mayShareAction } = options;
  if (!isSiteIsolate(state.iso)) {
    return finalizeActionAnswer({ cacheId: state.iso.cacheId, line: ctx.line, answer: options.answer, cacheKey: state.cacheKey, mayShare: mayShareAction, store: (entry) => storeRenderedInCache(deps, ctx, entry) });
  }
  const answer = guardSiteRedirectResponse(ctx.request, options.answer, ctx.grants.redirectPolicy);
  if (ctx.line.isPrivate || ctx.line.variantPreview) return markPrivateNoStoreResponse(answer);
  const ttl = sharedFreshness(answer);
  if (!(ttl > 0)) {
    return answer.headers.has(DEGRADED_HEADER) ? markPrivateNoStoreResponse(answer) : answer;
  }
  const etag = state.etagSeed ? await weakEtagOf(state.etagSeed) : null;
  const headers = new Headers(answer.headers);
  if (etag && (ctx.line.variantIds?.length || !headers.has('etag'))) headers.set('etag', etag);
  if (isHtmlOrDocument(answer)) headers.set('cache-control', browserCacheControl(ctx.line));
  storeRenderedInCache(deps, ctx, { cacheKey: state.cacheKey, answer, headers, ttl });
  if (ifNoneMatch && etagMatches(ifNoneMatch, headers.get('etag'))) {
    await answer.body?.cancel();
    return notModifiedResponse(headers);
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

/** STAGE 3 — executes the chosen line with edge-cache lookup, engine hand-over, ETag/304, and caching. */
export async function runAndCacheAnswer(deps: IGateDeps, ctx: IAnswerContext): Promise<Response> {
  const { request, site, line, telemetry } = ctx;
  const body = line.call?.body ?? (request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer());
  const blockWord = encodeBoundedBlock(line);
  const contentTag = contentTagFor(request, line, site.generation);
  const mayShare = !line.variantPreview && !line.isPrivate && !line.preview && !site.override;
  const { mayShareAction, cacheKey: actionKey } = await resolveActionCacheKey({
    deps, request, site, line, hasViewKey: Boolean(ctx.grants.viewKey), body, blockWord,
  });
  const keysOf = (target: ILineInstruction): { readonly cacheKey: Request | null; readonly etagSeed: string | null } => {
    const keyUrl = mayShare && site.generation
      ? buildCanonicalKeyUrl({ method: request.method, address: line.url, iso: target, epoch: site.epoch, content: contentTag })
      : null;
    return { cacheKey: buildCacheKey(deps.mosaicCache, keyUrl), etagSeed: keyUrl };
  };
  const initialKeys = actionKey ? { cacheKey: actionKey, etagSeed: null } : keysOf(line.iso);
  const state: IExecutionState = { iso: line.iso, engine: null, cacheKey: initialKeys.cacheKey, etagSeed: initialKeys.etagSeed };
  const ifNoneMatch = !mayShareAction && request.method === 'GET' ? request.headers.get('if-none-match') : null;
  const replay = createReplayBuilder({ request, line, body, blockWord, currentIso: () => state.iso, telemetry });

  const edgeHit = await tryServeFromEdgeCache(deps, ctx, { state, keysOf, ifNoneMatch });
  if (edgeHit) return edgeHit;

  const effectiveGrants = await resolvePrivateGrants(state.iso, Boolean(line.isPrivate), ctx.grants);
  const effectiveCtx: IAnswerContext = effectiveGrants === ctx.grants ? ctx : { ...ctx, grants: effectiveGrants };
  const { response: answer, fromCache } = await runWithEngineHandOver(deps, effectiveCtx, { state, keysOf, replay, ifNoneMatch });
  if (fromCache) return answer;
  return finalizeRenderedAnswer(deps, effectiveCtx, { state, answer, ifNoneMatch, mayShareAction });
}
