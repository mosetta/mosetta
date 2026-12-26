import { RedirectPolicy } from '@mosetta/core/internal';
import type { IRedirectPolicyContext } from '@mosetta/core/internal';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { DEGRADED_HEADER } from '@mosetta/router/core';
import { MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER } from '../factory/shared';
import { publicOriginOf } from '../seo';
import type { IBlueprint } from '../types';
import type { HeadChannel, IRedirectTarget } from './headChannel';
import type { IPrivateCaller, IShellChannel, IShellOptions, ISiteLineEnv } from './types';

export const REDIRECT_ABORT_REASON = Symbol('mosetta.ssr.redirect');

export function tracePageId(page: IBlueprint): string {
  if (typeof page.name === 'string' && page.name) return page.name;
  return typeof page.id === 'string' && /^[\x21-\x7e]{1,128}$/.test(page.id) ? page.id : '';
}

export function emitSsrDegradedTelemetry(options: {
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

/** Builds the fail-closed redirect validation context for an SSR request. */
export function buildSsrRedirectContext(request: Request, env: ISiteLineEnv | undefined): IRedirectPolicyContext {
  const requestOrigin = new URL(request.url).origin;
  const policy = env?.REDIRECT_POLICY;
  return {
    requestOrigin,
    canonicalOrigin: policy?.canonicalOrigin ?? publicOriginOf(request) ?? null,
    authOrigin: policy?.authOrigin ?? null,
    allowedOrigins: policy?.allowedOrigins ?? [],
    allowLocalhost: RedirectPolicy.isLocalhostOrigin(requestOrigin),
  };
}

/** Extracts the verified private caller from host invocation bindings (or inward identity header). */
export function resolveSsrPrivateCaller(request: Request, env: ISiteLineEnv | undefined): IPrivateCaller | null | undefined {
  if (env && 'PRIVATE_CALLER' in env && env.PRIVATE_CALLER !== undefined) return env.PRIVATE_CALLER;
  const raw = request.headers.get(IDENTITY_HEADER);
  if (!raw) return undefined;
  const parsed = HostContextCodec.parseCaller(raw);
  if (!parsed || typeof parsed.id !== 'string') return null;
  return {
    id: parsed.id,
    ...(typeof parsed.via === 'string' ? { via: parsed.via } : {}),
    ...(typeof parsed.login === 'string' ? { login: parsed.login } : {}),
    ...(Array.isArray(parsed.may) ? { may: parsed.may } : {}),
  };
}

/** Builds an empty HTTP redirect response with `Cache-Control: no-store` and no degraded marker. */
export function buildSsrRedirectResponse(
  target: IRedirectTarget,
  meta: { readonly matchedRoute?: string; readonly matchedPage?: string; readonly traceId?: string },
): Response {
  const headers = new Headers({
    location: target.location,
    'cache-control': 'no-store',
  });
  if (meta.matchedRoute) headers.set(MATCHED_ROUTE_HEADER, meta.matchedRoute);
  if (meta.matchedPage) headers.set(MATCHED_PAGE_HEADER, meta.matchedPage);
  if (meta.traceId) headers.set(TRACE_ID_HEADER, meta.traceId);
  return new Response(null, { status: target.status, headers });
}

/** Emits a warning log and optional telemetry event when a tile attempts a disallowed redirect. */
export function reportBlockedRedirect(options: {
  readonly env: ISiteLineEnv | undefined;
  readonly request: Request;
  readonly reason: string;
}): void {
  const { env, request, reason } = options;
  const url = new URL(request.url);
  console.warn('[mosetta ssr] blocked redirect target', { path: url.pathname, reason });
  if (!env?.TELEMETRY) return;
  const trace = new RequestTrace({
    traceId: request.headers.get(TRACE_ID_HEADER)?.trim() || undefined,
    stage: 'ssr',
    host: url.host,
    path: url.pathname,
  });
  trace.step('ssr.redirect.blocked', 'ssr', { level: 'warn', attrs: { reason } });
  void Promise.resolve(env.TELEMETRY.emit(trace.toEvents())).catch(() => undefined);
}

/** Returns optional client-side redirect policy snippet for the page envelope when configured. */
export function envelopeRedirectPolicyOf(env: ISiteLineEnv | undefined): {
  readonly redirectPolicy?: {
    readonly canonicalOrigin?: string | null;
    readonly authOrigin?: string | null;
    readonly allowedOrigins?: readonly string[];
  };
} {
  const policy = env?.REDIRECT_POLICY;
  if (!policy) return {};
  const hasAny = Boolean(policy.canonicalOrigin || policy.authOrigin || policy.allowedOrigins?.length);
  if (!hasAny) return {};
  return {
    redirectPolicy: {
      ...(policy.canonicalOrigin ? { canonicalOrigin: policy.canonicalOrigin } : {}),
      ...(policy.authOrigin ? { authOrigin: policy.authOrigin } : {}),
      ...(policy.allowedOrigins?.length ? { allowedOrigins: [...policy.allowedOrigins] } : {}),
    },
  };
}

/** Builds the `IShellChannel` bridged into React SSR render from `HeadChannel` and request env. */
export function buildShellChannel(request: Request, options: IShellOptions, channel: HeadChannel): IShellChannel {
  const policy = options.env?.REDIRECT_POLICY;
  const caller = resolveSsrPrivateCaller(request, options.env);
  return {
    holder: options.holder,
    addToHead: channel.addToHead.bind(channel),
    beginAction: channel.beginAction.bind(channel),
    completeAction: channel.completeAction.bind(channel),
    shipSettings: channel.shipSettings.bind(channel),
    requestOrigin: new URL(request.url).origin,
    redirect: channel.redirect.bind(channel),
    setStatus: channel.setStatus.bind(channel),
    ...(policy?.canonicalOrigin !== undefined ? { canonicalOrigin: policy.canonicalOrigin } : {}),
    ...(policy?.authConfigured !== undefined ? { authConfigured: policy.authConfigured } : {}),
    ...(caller !== undefined ? { caller } : {}),
  };
}

/** Builds standard HTML response headers for a completed SSR shell document. */
export function buildHtmlResponseHeaders(options: {
  readonly degraded: boolean;
  readonly matchedRoute?: string;
  readonly matchedPage?: string;
  readonly traceId?: string;
}): Headers {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  if (options.degraded) {
    headers.set(DEGRADED_HEADER, '1');
    headers.set('cache-control', 'no-store');
  }
  if (options.matchedRoute) headers.set(MATCHED_ROUTE_HEADER, options.matchedRoute);
  if (options.matchedPage) headers.set(MATCHED_PAGE_HEADER, options.matchedPage);
  if (options.traceId) headers.set(TRACE_ID_HEADER, options.traceId);
  return headers;
}
