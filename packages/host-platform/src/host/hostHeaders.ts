import type { IDisabledExtension } from '@mosetta/core/internal';
import { parseTileId } from '@mosetta/core/naming';
import { DRAFT_ACCESS_HEADER, HostContextCodec, SITE_HEADER } from '@mosetta/server-action/core';
import type { ISiteCode } from '@mosetta/server-action/core';
import { DISABLED_DISTRIBUTIONS_HEADER, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions, PRIVATE_PAGE_HEADER, RETIRED_VERSIONS_HEADER } from '@mosetta/server/factoryGate';
import { PUBLIC_ORIGIN_HEADER } from '@mosetta/server/seo';
import type { IResponseCache } from '@mosetta/server/types';
import { crossOrigin } from './gateKeeper';
import type { IHostConfig } from './hostConfigTypes';
import { hostSessionOf } from './hostIdentity';
import type { IHostSession } from './hostIdentity';

export const edgeCache = (): IResponseCache | null => {
  const store = (globalThis as { caches?: { default?: IResponseCache } }).caches?.default;
  return store ?? null;
};

/**
 * The project's public origin for the render — canonical addresses, alternates, the sitemap name
 * it, never the host the request reached us on (a client's proxy serves our pages under their
 * domain). Set only here; one arriving from outside is dropped.
 */
export function withPublicOrigin(request: Request, publicOrigin: string): Request {
  const headers = new Headers(request.headers);
  headers.delete(PUBLIC_ORIGIN_HEADER);
  if (publicOrigin) headers.set(PUBLIC_ORIGIN_HEADER, publicOrigin);
  return new Request(request, { headers });
}

export const jsonError = (status: number, code: string): Response => new Response(JSON.stringify({ error: { code } }), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

/** Rebuild only one event's allowance view from the selected credential's current ceiling. */
export async function boundedHostConfig<C extends IHostConfig>(config: C): Promise<C> {
  const caller = await config.identity?.caller() ?? null;
  return {
    ...config,
    people: new Map(caller ? [[caller.person.id, caller.current.may]] : []),
    scopeIds: caller?.current.scopeIds ?? config.scopeIds ?? [],
  };
}

export async function editorsOnly(
  request: Request,
  config: IHostConfig,
  answer: (session: IHostSession) => Promise<Response>,
): Promise<Response> {
  if (!request.headers.has('authorization') && request.method !== 'GET' && request.method !== 'HEAD' && crossOrigin(request)) {
    return jsonError(403, 'CROSS_ORIGIN');
  }
  const caller = await config.identity?.caller() ?? null;
  const session = hostSessionOf(caller);
  if (!session) return jsonError(401, 'SIGN_IN_REQUIRED');
  if (!caller!.current.may.length) return jsonError(403, 'FORBIDDEN');
  return answer(session);
}

/** Human access only. Technical service connections are handled by the separate serviceCall port. */
export function editorsOrGranted(
  ...args: [request: Request, config: IHostConfig, door: string, answer: (session: IHostSession) => Promise<Response>]
): Promise<Response> {
  const [request, config, , answer] = args;
  return editorsOnly(request, config, answer);
}

/**
 * The distributions the project disconnected, named for the runner on every request:
 * the registry's word, set only here — one arriving from outside is dropped.
 */
export function withDisabledDistributions(request: Request, namespaces: readonly string[]): Request {
  const headers = new Headers(request.headers);
  headers.delete(DISABLED_DISTRIBUTIONS_HEADER);
  if (namespaces.length) headers.set(DISABLED_DISTRIBUTIONS_HEADER, namespaces.join(','));
  return new Request(request, { headers });
}

/**
 * Legacy palette releases (`pkg@ver`) emergency-retired by the project, set strictly by the host.
 * Any incoming value from outside is always dropped.
 */
export function withRetiredVersions(request: Request, versions: readonly string[]): Request {
  const headers = new Headers(request.headers);
  headers.delete(RETIRED_VERSIONS_HEADER);
  if (versions.length) headers.set(RETIRED_VERSIONS_HEADER, versions.join(','));
  return new Request(request, { headers });
}

/**
 * Individually disabled palette extensions (UI slots and data points), set strictly by the host.
 * Any incoming value from outside is dropped.
 */
export function withDisabledExtensions(request: Request, disabled: readonly IDisabledExtension[]): Request {
  const headers = new Headers(request.headers);
  headers.delete(DISABLED_EXTENSIONS_HEADER);
  const encoded = encodeDisabledExtensions(disabled);
  if (encoded) headers.set(DISABLED_EXTENSIONS_HEADER, encoded);
  return new Request(request, { headers });
}

/**
 * Whether the caller's server actions may read the blocks of the site's drafts (a call from a
 * draft's preview): its editors may, and whoever holds a view key's cookie for the preview the
 * call comes from. Said only here — one arriving from outside is dropped.
 */
export function withDraftAccess(request: Request, allowed: boolean): Request {
  const headers = new Headers(request.headers);
  headers.delete(DRAFT_ACCESS_HEADER);
  if (allowed) headers.set(DRAFT_ACCESS_HEADER, '1');
  return new Request(request, { headers });
}

/** Marks an editing surface or private-site page so FactoryGate bypasses shared HTML caching. */
export function withPrivatePage(request: Request, isPrivate: boolean): Request {
  const headers = new Headers(request.headers);
  headers.delete(PRIVATE_PAGE_HEADER);
  if (isPrivate) headers.set(PRIVATE_PAGE_HEADER, '1');
  return new Request(request, { headers });
}

/** Public callback routing metadata only; no credential, person assertion or HMAC key. */
export function withSite(request: Request, code?: ISiteCode | null): Request {
  const headers = new Headers(request.headers);
  headers.set(SITE_HEADER, HostContextCodec.encodeSite({ origin: new URL(request.url).origin, ...(code ? { code } : {}) }));
  return new Request(request, { headers });
}

/** the most a visitor may send to a server action — a form, not an upload */
export const VISITOR_BODY_MAX = 64 * 1024;

const ACTION_PATH_RE = /^\/api\/server-action\/([A-Za-z0-9_.-]+)\//;

function actionModuleOf(pathname: string): string {
  if (!pathname.startsWith('/api/server-action/')) return 'unknown';
  const rest = pathname.slice('/api/server-action/'.length);
  const slash = rest.lastIndexOf('/');
  if (slash > 0 && parseTileId(rest.slice(0, slash))) return rest.slice(0, slash);
  return ACTION_PATH_RE.exec(pathname)?.[1] ?? 'unknown';
}

/** a body read up to `max` bytes; null — it is larger (a request need not say its length: HTTP/2 does not) */
export async function boundedBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(read.value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.byteLength;
  }
  return whole;
}

function visitorError(status: number, code: string, message: string): Response {
  const extra: Record<string, string> = status === 429 ? { 'retry-after': '60' } : {};
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

/**
 * A visitor's call kept within bounds before it costs anything: how often one address may call one
 * module — a server action is an address anybody may call, spam included — and a form's size.
 * Within them, the request goes on with its body read.
 */
export async function visitorBounds(request: Request, config: IHostConfig): Promise<Response | Request> {
  const tooLarge = (): Response => visitorError(413, 'TOO_LARGE', `a visitor sends at most ${VISITOR_BODY_MAX} bytes`);
  if (Number(request.headers.get('content-length') ?? 0) > VISITOR_BODY_MAX) return tooLarge();
  const limiter = config.publicActions;
  if (limiter) {
    const url = new URL(request.url);
    const module = actionModuleOf(url.pathname);
    const address = config.clientIp?.(request) ?? 'unknown';
    const { success } = await limiter.limit({ key: `${url.host}|${module}|${address}` });
    if (!success) return visitorError(429, 'RATE_LIMITED', 'too many calls from this address — try again in a minute');
  }
  if (request.method === 'GET' || request.method === 'HEAD') return request;
  const body = await boundedBody(request, VISITOR_BODY_MAX);
  return body ? new Request(request, { body }) : tooLarge();
}
