import type { IDisabledExtension } from '@mosetta/core/internal';
import { parseTileId } from '@mosetta/core/naming';
import { DRAFT_ACCESS_HEADER, HostContextCodec, SITE_HEADER } from '@mosetta/server-action/core';
import type { ISiteCode } from '@mosetta/server-action/core';
import { DISABLED_DISTRIBUTIONS_HEADER, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions, PRIVATE_PAGE_HEADER, RETIRED_VERSIONS_HEADER } from '@mosetta/server/factoryGate';
import { PREVIEW_OVERRIDE_HEADER } from '@mosetta/server/previewOverride';
import { PUBLIC_ORIGIN_HEADER, SITE_ICON_HEADER } from '@mosetta/server/seo';
import type { IRenderEnv, IResponseCache } from '@mosetta/server/types';
import { disabledAtPath } from '../palettes/installedServices';
import { MOSETTA_ICON } from './siteIcon';
import { crossOrigin, isEditingSurface, withProjectIdentity } from './gateKeeper';
import type { IHostConfig } from './hostConfigTypes';
import { hostSessionOf } from './hostIdentity';
import type { IHostSession } from './hostIdentity';

export const edgeCache = (): IResponseCache | null => {
  const store = (globalThis as { caches?: { default?: IResponseCache } }).caches?.default;
  return store ?? null;
};

function setOptional(headers: Headers, name: string, value: string | null | undefined): void {
  if (value == null) headers.delete(name);
  else headers.set(name, value);
}

function withHeader(request: Request, name: string, value: string | null | undefined): Request {
  const headers = new Headers(request.headers);
  setOptional(headers, name, value);
  return new Request(request, { headers });
}

/**
 * The project's public origin for the render — canonical addresses, alternates, the sitemap name
 * it, never the host the request reached us on (a client's proxy serves our pages under their
 * domain). Set only here; one arriving from outside is dropped.
 */
export function withPublicOrigin(request: Request, publicOrigin: string): Request {
  return withHeader(request, PUBLIC_ORIGIN_HEADER, publicOrigin || null);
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
  return withHeader(request, DISABLED_DISTRIBUTIONS_HEADER, namespaces.length ? namespaces.join(',') : null);
}

/**
 * Legacy palette releases (`pkg@ver`) emergency-retired by the project, set strictly by the host.
 * Any incoming value from outside is always dropped.
 */
export function withRetiredVersions(request: Request, versions: readonly string[]): Request {
  return withHeader(request, RETIRED_VERSIONS_HEADER, versions.length ? versions.join(',') : null);
}

/**
 * Individually disabled palette extensions (UI slots and data points), set strictly by the host.
 * Any incoming value from outside is dropped.
 */
export function withDisabledExtensions(request: Request, disabled: readonly IDisabledExtension[]): Request {
  return withHeader(request, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions(disabled) || null);
}

/**
 * Whether the caller's server actions may read the blocks of the site's drafts (a call from a
 * draft's preview): its editors may, and whoever holds a view key's cookie for the preview the
 * call comes from. Said only here — one arriving from outside is dropped.
 */
export function withDraftAccess(request: Request, allowed: boolean): Request {
  return withHeader(request, DRAFT_ACCESS_HEADER, allowed ? '1' : null);
}

export function prepareRunnerInward(
  admitted: Request,
  config: Pick<IHostConfig, 'projectId' | 'scopeIds' | 'editPages' | 'publicOrigin' | 'disabledDistributions' | 'renderDisabled' | 'disabledExtensions' | 'retiredPaletteVersions'>,
  options: { readonly hasPreview: boolean; readonly lookKey: string | null },
): Request {
  const url = new URL(admitted.url);
  const identified = withProjectIdentity(admitted, null, {
    projectId: config.projectId ?? 'site',
    scopeIds: config.scopeIds ?? ['common'],
  });
  const isPrivatePage = !url.pathname.startsWith('/api/server-action/') && isEditingSurface(url, config);
  // withProjectIdentity owns a fresh Request. Rewrapping its body for every header would chain stream transfers.
  const { headers } = identified;
  const disabled = disabledAtPath(url.pathname, config.disabledDistributions, config.renderDisabled);
  const retired = config.retiredPaletteVersions;
  setOptional(headers, PUBLIC_ORIGIN_HEADER, config.publicOrigin || null);
  setOptional(headers, DISABLED_DISTRIBUTIONS_HEADER, disabled.length ? disabled.join(',') : null);
  setOptional(headers, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions(config.disabledExtensions ?? []) || null);
  setOptional(headers, RETIRED_VERSIONS_HEADER, retired?.length ? retired.join(',') : null);
  setOptional(headers, DRAFT_ACCESS_HEADER, options.hasPreview ? '1' : null);
  setOptional(headers, PRIVATE_PAGE_HEADER, isPrivatePage ? '1' : null);
  setOptional(headers, PREVIEW_OVERRIDE_HEADER, options.lookKey || null);
  headers.set(SITE_ICON_HEADER, MOSETTA_ICON);
  return identified;
}

/** Public callback routing metadata only; no credential, person assertion or HMAC key. */
export function withActionSite(request: Request, allowed: boolean, code?: ISiteCode | null): Request {
  const headers = new Headers(request.headers);
  setOptional(headers, DRAFT_ACCESS_HEADER, allowed ? '1' : null);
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

/** Builds trusted per-request `IRenderEnv` with redirect allowlist and lazy private SSR identity. */
export function renderEnvOf(config: IHostConfig): IRenderEnv {
  return {
    runtimeContext: config.runtimeContext?.read,
    VARIANT_SECRET: config.sessionSecret ?? undefined,
    variantSubject: async () => (await config.identity?.caller())?.person.id,
    redirectPolicy: {
      canonicalOrigin: config.canonicalOrigin ?? config.publicOrigin ?? null,
      authOrigin: config.authOrigin ?? null,
      allowedOrigins: config.allowedRedirectOrigins ?? [],
      authConfigured: Boolean(config.identity),
    },
    privateIdentity: config.identity
      ? async () => {
        const caller = await config.identity!.caller();
        if (!caller) return null;
        return { id: caller.person.id, via: caller.person.via, login: caller.person.login, may: caller.current.may };
      }
      : undefined,
  };
}
