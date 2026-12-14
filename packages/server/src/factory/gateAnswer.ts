import { CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSE_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { BLOCK_HEADER, ENDPOINT_HEADER, HostContextCodec, IDENTITY_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { SITE_ICON_HEADER } from '../seo';
import type { ServerTiming } from '../serverTiming';
import { CACHE_KEY_PARAM, disabledDistributionsOf, pageCallerWord } from '../siteComposition';
import { disabledExtensionsOf } from '../ssr/extensions';
import type { IResponseCache } from '../types';
import { buildSiteLine } from './gateRouting';
import type { IGateDeps, ILineChosen, ISiteAsked } from './gateRouting';
import type { IFactoryTelemetry } from './gateTelemetry';
import { BLOCK_WORD_MAX, CACHEABLE_ID_RE, RENDER_CONTROL_HEADER, asServed, handOverRecord, iconTagOf, inwardHeaders, isEngineId, isSiteIsolate, text } from './shared';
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
}

function buildCacheKey(cache: IResponseCache | null, options: {
  readonly method: string;
  readonly address: URL;
  readonly iso: ILineInstruction;
  readonly epoch: string;
  readonly content: string | null;
}): Request | null {
  if (!cache || options.method !== 'GET' || !CACHEABLE_ID_RE.test(options.iso.cacheId)) return null;
  const url = new URL(options.address);
  url.searchParams.set(CACHE_KEY_PARAM, `${options.iso.cacheId}@${options.epoch}${options.content ? `@${options.content}` : ''}@http2`);
  return new Request(url.toString(), { method: 'GET' });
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
    const headers = inwardHeaders(ctx.request.headers);
    if (flags.recomposed) headers.set(RECOMPOSED_HEADER, '1');
    if (flags.engine) headers.set(SITE_ENGINE_HEADER, flags.engine);
    if (ctx.line.vouched) headers.set(CONTENT_GENERATION_HEADER, ctx.line.vouched);
    if (ctx.blockWord) headers.set(BLOCK_HEADER, ctx.blockWord);
    if (ctx.line.endpointWord) headers.set(ENDPOINT_HEADER, ctx.line.endpointWord);
    if (ctx.telemetry?.trace.traceId) headers.set(TRACE_ID_HEADER, ctx.telemetry.trace.traceId);
    if (ctx.line.call?.body) headers.set('content-type', 'application/json');
    if (isSiteIsolate(ctx.currentIso())) {
      headers.delete(SITE_HEADER);
      headers.delete('authorization');
      headers.delete(PROJECT_ACCESS_HEADER);
      const who = pageCallerWord(headers.get(IDENTITY_HEADER));
      if (who) headers.set(IDENTITY_HEADER, who);
      else headers.delete(IDENTITY_HEADER);
    }
    return new Request(ctx.line.call?.url ?? ctx.line.url.toString(), { method, headers, body: ctx.body, signal: ctx.request.signal });
  };
}

function freshnessSeconds(headers: Headers): number {
  const directives = (headers.get('cache-control') ?? '').toLowerCase().split(',').map((part) => part.trim());
  if (directives.some((part) => /^(?:private|no-store|no-cache)(?:\s*=|$)/.test(part))) return 0;
  const getLifetime = (name: string): number | undefined => {
    const values = directives.filter((part) => part.split('=')[0].trim() === name);
    if (!values.length) return undefined;
    const value = values[0].slice(name.length).trim().match(/^=\s*(?:"(\d+)"|(\d+))$/);
    return values.length === 1 && value ? Number(value[1] ?? value[2]) : 0;
  };
  const date = Date.parse(headers.get('date') ?? '');
  const age = Math.max(Number(headers.get('age') ?? 0), Number.isFinite(date) ? Math.floor((Date.now() - date) / 1000) : 0, 0);
  const explicit = getLifetime('s-maxage') ?? getLifetime('max-age');
  const expires = headers.get('expires');
  if (explicit === undefined && expires !== null) return Math.min(600, Math.floor((Date.parse(expires) - Date.now()) / 1000));
  return Math.min(600, (explicit ?? 600) - age);
}

/** The shared cache has URL-only keys and no revalidation operation. */
function sharedFreshness(answer: Response): number {
  const headers = answer.headers;
  if (answer.status !== 200 || headers.has(RECOMPOSE_HEADER) || headers.has(RECOMPOSE_REFS_HEADER)
    || headers.has(SITE_ENGINE_HEADER) || headers.has(DEGRADED_HEADER) || headers.has('set-cookie')
    || headers.get('vary')?.trim()) return 0;
  return freshnessSeconds(headers);
}

function encodeBoundedBlock(line: ILineChosen): string | null {
  const word = line.block ? HostContextCodec.encodeBlock(line.block) : null;
  if (word && word.length > BLOCK_WORD_MAX) {
    console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${word.length} bytes) — the action is told of no block`);
    return null;
  }
  return word;
}

function storeAnswerIfCacheable(deps: IGateDeps, ctx: IAnswerContext, options: { readonly cacheKey: Request | null; readonly answer: Response }): void {
  if (!options.cacheKey) return;
  const ttl = sharedFreshness(options.answer);
  if (!(ttl > 0)) return;
  const stored = new Response(options.answer.clone().body, options.answer);
  stored.headers.set(RENDER_CONTROL_HEADER, options.answer.headers.get('cache-control') ?? '');
  stored.headers.set('Cache-Control', `public, max-age=${Math.floor(ttl)}`);
  ctx.waitUntil(deps.mosaicCache!.put(options.cacheKey, stored).catch(() => undefined));
}

async function matchEdgeCache(deps: IGateDeps, timing: ServerTiming, key: Request | null): Promise<Response | null> {
  if (!key) return null;
  return (await timing.measure('cache', () => deps.mosaicCache!.match(key).catch(() => undefined))) ?? null;
}

async function switchToEngine(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: { readonly next: string; readonly state: IExecutionState; readonly keyOf: (target: ILineInstruction) => Request | null },
): Promise<Response | null> {
  if (!isEngineId(options.next)) return text(502, `mosetta factory gate: bad engine hand-over (${options.next})`);
  deps.engines.set(ctx.line.address, options.next);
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
  options.state.iso = handed;
  options.state.engine = options.next;
  options.state.cacheKey = options.keyOf(handed);
  const found = await matchEdgeCache(deps, ctx.timing, options.state.cacheKey);
  return found && !found.headers.has(SITE_ENGINE_HEADER) ? asServed(found) : null;
}

async function tryServeFromEdgeCache(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: { readonly state: IExecutionState; readonly keyOf: (target: ILineInstruction) => Request | null },
): Promise<Response | null> {
  const cached = await matchEdgeCache(deps, ctx.timing, options.state.cacheKey);
  if (!cached) return null;
  const word = cached.headers.get(SITE_ENGINE_HEADER);
  if (word === null) {
    ctx.telemetry?.trace.step('cache.hit', 'edge', { statusCode: cached.status });
    return asServed(cached);
  }
  await cached.text();
  return switchToEngine(deps, ctx, { next: word, state: options.state, keyOf: options.keyOf });
}

async function runWithEngineHandOver(
  deps: IGateDeps,
  ctx: IAnswerContext,
  options: {
    readonly state: IExecutionState;
    readonly keyOf: (target: ILineInstruction) => Request | null;
    readonly replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request;
  },
): Promise<Response> {
  const { site, grants, timing, waitUntil } = ctx;
  const { state, keyOf, replay } = options;
  const invoke = (flags: { readonly engine?: string | null }) => deps.lines.runLearning({
    iso: state.iso, replay, flags, resolver: site.resolver, selector: site.selector,
    epoch: site.epoch, registry: site.registry, grants, timing, look: site.override?.key ?? null,
  });
  const first = await invoke(state.engine ? { engine: state.engine } : {});
  if (state.engine !== null || !isSiteIsolate(state.iso) || !first.headers.has(SITE_ENGINE_HEADER)) return first;
  const word = first.headers.get(SITE_ENGINE_HEADER) ?? '';
  await first.body?.cancel();
  if (state.cacheKey && isEngineId(word)) waitUntil(deps.mosaicCache!.put(state.cacheKey, handOverRecord(word)).catch(() => undefined));
  const moved = await switchToEngine(deps, ctx, { next: word, state, keyOf });
  if (moved) return moved;
  const second = await invoke({ engine: state.engine });
  return second.headers.has(SITE_ENGINE_HEADER) ? text(502, 'mosetta factory gate: engine hand-over limit (1) exceeded') : second;
}

/** STAGE 3 — executes the chosen line with edge-cache lookup, engine hand-over, and caching. */
export async function runAndCacheAnswer(deps: IGateDeps, ctx: IAnswerContext): Promise<Response> {
  const { request, site, line, telemetry } = ctx;
  const body = line.call?.body ?? (request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer());
  const blockWord = encodeBoundedBlock(line);
  const icon = request.headers.get(SITE_ICON_HEADER);
  const contentTag = site.generation ? (icon ? `${site.generation}@${iconTagOf(icon)}` : site.generation) : null;
  const mayShare = !request.headers.has('authorization') && !request.headers.has('cookie')
    && !request.headers.has(IDENTITY_HEADER)
    && !/\b(?:no-cache|no-store|max-age=0)\b/i.test(request.headers.get('cache-control') ?? '');
  const keyOf = (target: ILineInstruction): Request | null => (mayShare && site.generation && !site.override
    ? buildCacheKey(deps.mosaicCache, { method: request.method, address: line.url, iso: target, epoch: site.epoch, content: contentTag })
    : null);
  const state: IExecutionState = { iso: line.iso, engine: null, cacheKey: keyOf(line.iso) };
  const replay = createReplayBuilder({ request, line, body, blockWord, currentIso: () => state.iso, telemetry });

  const edgeHit = await tryServeFromEdgeCache(deps, ctx, { state, keyOf });
  if (edgeHit) return edgeHit;

  const answer = await runWithEngineHandOver(deps, ctx, { state, keyOf, replay });
  storeAnswerIfCacheable(deps, ctx, { cacheKey: state.cacheKey, answer });
  return answer;
}
