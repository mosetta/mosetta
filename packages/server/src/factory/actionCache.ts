// Declarative server-action caching (`PM-0086`): strict public action header allowlist,
// canonical argument hashing, shared `IResponseCache` key construction, and outward Cache-Control.
import { DEGRADED_HEADER, ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { formatClientActionCacheControl } from '@mosetta/server-action/core';
import { BROWSER_CACHE_MAX_S } from '../browserCaching';
import { jsonErrorResponse } from '../internal/httpHelpers';
import { PUBLIC_ORIGIN_HEADER } from '../seo';
import { inwardHeaders } from './boundaryHeaders';
import type { IRequestExecution } from './requestExecution';
import type { IGrants } from './shared';
import type { IGateDeps, ILineChosen, ISiteAsked } from './gateRouting';

const PUBLIC_ACTION_ALLOWLIST = [
  'accept',
  'content-type',
  PUBLIC_ORIGIN_HEADER,
] as const;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** True when the routed line is a server action declaring `cache.server`. */
export function isServerCachedAction(line: ILineChosen): boolean {
  return line.iso.cacheId.startsWith('sa:') && (line.actionCache?.server?.ttlSec ?? 0) > 0;
}

/**
 * Strict fail-safe allowlist of headers allowed into a `cache.server` action isolate.
 * Guarantees `Cookie`, `Authorization`, `IDENTITY_HEADER`, `PROJECT_ACCESS_HEADER`,
 * `DRAFT_ACCESS_HEADER`, and arbitrary custom headers never reach a shared-cached action.
 */
export function publicActionInwardHeaders(from: Headers): Headers {
  const headers = new Headers();
  for (const name of PUBLIC_ACTION_ALLOWLIST) {
    const value = from.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableJsonStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJsonStringify(entry)}`);
  return `{${entries.join(',')}}`;
}

async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const raw = typeof bytes === 'string' ? textEncoder.encode(bytes) : bytes;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const lower = contentType.toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

/** Rejects empty or malformed JSON bodies for POST server-action requests before entering an action isolate. */
export async function guardActionJsonBody(request: Request, line: ILineChosen): Promise<Response | null> {
  if (!line.iso.cacheId.startsWith('sa:') || line.endpointWord !== null || line.call?.body || request.method !== 'POST') {
    return null;
  }
  const contentType = request.headers.get('content-type');
  if (!isJsonContentType(contentType)) return null;
  const raw = await request.clone().text();
  if (!raw.trim()) {
    if (!contentType && !line.actionDescribed) return null;
    return jsonErrorResponse(400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
  }
  try {
    JSON.parse(raw);
    return null;
  } catch {
    // safe: malformed JSON body rejected with structured 400 before invoking action isolate
    return jsonErrorResponse(400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
  }
}

/** Deterministic SHA-256 hex hash of canonicalized JSON action arguments (or raw body for custom serializers). */
export async function canonicalArgsHashOf(options: {
  readonly body: string | ArrayBuffer | null;
  readonly contentType: string | null;
}): Promise<string> {
  const { body, contentType } = options;
  if (body === null) return sha256Hex('');
  const rawBytes = typeof body === 'string' ? textEncoder.encode(body) : new Uint8Array(body);
  if (rawBytes.byteLength === 0) return sha256Hex('');
  if (isJsonContentType(contentType)) {
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(rawBytes));
      return await sha256Hex(stableJsonStringify(parsed));
    } catch {
      // fallback: invalid JSON body falls back to raw byte digest (action validation will reject with 400)
    }
  }
  const prefix = textEncoder.encode(`${(contentType ?? '').toLowerCase()}\0`);
  const combined = new Uint8Array(prefix.byteLength + rawBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(rawBytes, prefix.byteLength);
  return sha256Hex(combined);
}

export interface IServerActionCacheKeyInput {
  readonly scope: string;
  readonly selector: string;
  readonly origin: string;
  readonly iso: ILineInstruction;
  readonly actionName: string;
  readonly epoch: string;
  readonly method?: string;
  readonly search?: string;
  readonly body: string | ArrayBuffer | null;
  readonly contentType: string | null;
  readonly blockWord: string | null;
}

function canonicalSearchOf(search: string | undefined): string {
  if (!search) return '';
  const params = new URLSearchParams(search);
  params.sort();
  return params.toString();
}

/**
 * Builds a synthetic `GET` cache-key Request compatible with both Cloudflare `caches.default`
 * and VPS `FsResponseCache`, keyed by `(projectId + actionId + paletteVersion + method + search + canonicalArgsHash)`.
 */
export async function buildServerActionCacheKey(input: IServerActionCacheKeyInput): Promise<Request> {
  const moduleId = input.iso.cacheId.slice('sa:'.length);
  const entryIntegrity = input.iso.modules[ISOLATE_ENTRY_MODULE]?.integrity ?? '';
  const [projectHash, versionHash, baseArgsHash] = await Promise.all([
    sha256Hex(`${input.scope}\0${input.selector}`),
    sha256Hex(entryIntegrity || input.epoch),
    canonicalArgsHashOf({ body: input.body, contentType: input.contentType }),
  ]);
  const effectiveMethod = (input.method ?? 'POST').toUpperCase();
  const canonicalSearch = canonicalSearchOf(input.search);
  const argsHash = await sha256Hex(`${effectiveMethod}\0${canonicalSearch}\0${baseArgsHash}\0${input.blockWord ?? ''}`);
  const keyUrl = new URL('/__mosetta__/action-cache', input.origin);
  keyUrl.searchParams.set('p', projectHash.slice(0, 24));
  keyUrl.searchParams.set('a', `${moduleId}/${input.actionName}`);
  keyUrl.searchParams.set('v', versionHash.slice(0, 16));
  keyUrl.searchParams.set('k', argsHash);
  return new Request(keyUrl.toString(), { method: 'GET' });
}

function isDeclaredClientCacheHeader(line: ILineChosen | undefined, raw: string): boolean {
  const client = line?.actionCache?.client;
  if (!client || !(client.ttlSec > 0)) return false;
  return raw.trim().toLowerCase() === formatClientActionCacheControl(client).toLowerCase();
}

function hasUncacheableActionControl(headers: Headers, line?: ILineChosen): boolean {
  const raw = headers.get('cache-control');
  if (!raw || isDeclaredClientCacheHeader(line, raw)) return false;
  const directives = raw.toLowerCase().split(',').map((part) => part.trim());
  return directives.some((part) => (
    /^(?:private|no-store|no-cache)(?:\s*=|$)/.test(part)
    || /^(?:s-maxage|max-age)\s*=\s*"?0"?$/.test(part)
  ));
}

function hasUncacheableActionVary(headers: Headers): boolean {
  const raw = headers.get('vary');
  if (!raw) return false;
  return raw.split(',').some((part) => {
    const name = part.trim().toLowerCase();
    return Boolean(name) && name !== 'accept-encoding';
  });
}

/** True when a server action response is safe to store in the shared `IResponseCache`. */
export function isServerActionResponseCacheable(answer: Response, line?: ILineChosen): boolean {
  if (answer.status !== 200) return false;
  if (answer.headers.has(DEGRADED_HEADER) || answer.headers.has('set-cookie')) return false;
  if (hasUncacheableActionControl(answer.headers, line) || hasUncacheableActionVary(answer.headers)) return false;
  const contentType = (answer.headers.get('content-type') ?? '').toLowerCase();
  return !contentType.includes('text/event-stream');
}

/** Bounded shared server-cache TTL in seconds (0 when server caching is disabled). */
export function serverActionCacheTtl(line: ILineChosen): number {
  const ttl = line.actionCache?.server?.ttlSec ?? 0;
  return ttl > 0 ? Math.max(1, Math.min(BROWSER_CACHE_MAX_S, Math.floor(ttl))) : 0;
}

/** Computes the outward browser `Cache-Control` for a server action declaring `cache`, or `null` when uncached. */
export function actionOutwardCacheControl(line: ILineChosen, answer: Response): string | null {
  if (!line.actionCache) return null;
  if (
    answer.status === 200
    && !answer.headers.has(DEGRADED_HEADER)
    && !hasUncacheableActionControl(answer.headers, line)
    && (line.actionCache.client?.ttlSec ?? 0) > 0
  ) {
    return formatClientActionCacheControl(line.actionCache.client!);
  }
  return 'private, no-store';
}

/** True when a routed server action may read from and populate the shared `IResponseCache`. */
export function mayShareServerAction(input: {
  readonly line: ILineChosen;
  readonly hasOverride: boolean;
  readonly hasViewKey: boolean;
  readonly method: string;
}): boolean {
  const { line, hasOverride, hasViewKey, method } = input;
  return isServerCachedAction(line)
    && !line.preview
    && !hasOverride
    && !hasViewKey
    && !line.block?.draft
    && (method === 'POST' || method === 'GET');
}

/** Resolves the shared server-action cache key when eligible and a response cache is configured. */
export async function resolveActionCacheKey(options: {
  readonly deps: Pick<IGateDeps, 'scope' | 'mosaicCache'>;
  readonly request: Request;
  readonly site: Pick<ISiteAsked, 'selector' | 'epoch' | 'override'>;
  readonly line: ILineChosen;
  readonly hasViewKey: boolean;
  readonly body: string | ArrayBuffer | null;
  readonly blockWord: string | null;
}): Promise<{ readonly mayShareAction: boolean; readonly cacheKey: Request | null }> {
  const { deps, request, site, line, hasViewKey, body, blockWord } = options;
  const mayShareAction = mayShareServerAction({
    line, hasOverride: Boolean(site.override), hasViewKey, method: request.method,
  });
  if (!mayShareAction || !deps.mosaicCache) return { mayShareAction, cacheKey: null };
  const cacheKey = await buildServerActionCacheKey({
    scope: deps.scope,
    selector: site.selector,
    origin: line.url.origin,
    iso: line.iso,
    actionName: line.actionName ?? '',
    epoch: site.epoch,
    method: request.method,
    search: line.url.search,
    body,
    contentType: line.call?.body ? 'application/json' : request.headers.get('content-type'),
    blockWord,
  });
  return { mayShareAction, cacheKey };
}

/** Selects strict allowlist headers for `cache.server` actions, or standard inward headers otherwise. */
export function actionInwardHeaders(line: ILineChosen, from: Headers): Headers {
  return isServerCachedAction(line) ? publicActionInwardHeaders(from) : inwardHeaders(from);
}

/** Finalizes a non-site isolate response (handles `sa:` server action caching and outward Cache-Control). */
export function finalizeActionAnswer(options: {
  readonly cacheId: string;
  readonly line: ILineChosen;
  readonly answer: Response;
  readonly cacheKey: Request | null;
  readonly mayShare: boolean;
  readonly store: (entry: { readonly cacheKey: Request | null; readonly answer: Response; readonly headers: Headers; readonly ttl: number }) => void;
}): Response {
  const { cacheId, line, answer, cacheKey, mayShare, store } = options;
  if (!cacheId.startsWith('sa:')) return answer;
  const control = actionOutwardCacheControl(line, answer);
  if (mayShare && cacheKey && isServerActionResponseCacheable(answer, line)) {
    const ttl = serverActionCacheTtl(line);
    const headers = new Headers(answer.headers);
    headers.set('cache-control', control ?? 'private, no-store');
    if (ttl > 0) store({ cacheKey, answer, headers, ttl });
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
  }
  if (control === null) return answer;
  const headers = new Headers(answer.headers);
  headers.set('cache-control', control);
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

/** Merges per-request execution grants, stripping personal/private grants for `cache.server` actions. */
export function mergeActionExecutionGrants(base: IGrants, context: IRequestExecution, serverCached: boolean): IGrants {
  const shared = {
    ...base,
    secrets: context.secrets === undefined ? base.secrets : context.secrets,
    database: context.database === undefined ? base.database : context.database,
  };
  if (serverCached) {
    return { ...shared, callerOutbound: null, personal: null, platform: null, code: null };
  }
  return {
    ...shared,
    store: context.store ?? base.store,
    callerOutbound: context.callerOutbound ?? null,
    personal: context.personal ?? null,
    platform: context.platform ?? null,
    code: context.code ?? null,
  };
}

/** Applies `private, no-store` on private-scoped actions unless an explicit `cache.client` 200 OK policy applies. */
export function applyAdmittedCacheControl(
  answer: Response,
  context: IRequestExecution,
  options: { readonly hasViewKey: boolean; readonly hasClientCache: boolean },
): Response {
  const hasPrivateScope = Boolean(context.personal || context.platform || context.code || context.store || options.hasViewKey);
  if (!hasPrivateScope) return answer;
  if (options.hasClientCache && answer.status === 200 && !answer.headers.has(DEGRADED_HEADER)) return answer;
  const headers = new Headers(answer.headers);
  headers.set('cache-control', 'private, no-store');
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}
