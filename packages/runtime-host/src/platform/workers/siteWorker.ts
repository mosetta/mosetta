import { IdentityBrowserHttp } from '@mosetta/auth-service';
import { TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { safeTelemetryScriptJson } from '../nativeSchema';
import type { INativeWorkerEnv } from '../sqlAdapter';
import {
  createSiteAuthClient,
  handleSiteDistributionExtensions,
  handleSiteExtensionPoint,
  handleSiteMediaList,
  handleSiteMediaResource,
  handleSitePreviewOpen,
  handleSiteProject,
  handleSiteRbac,
  handleSiteTelemetryBeacon,
  invokePlatform,
} from './siteDoors';
import type { ISiteHostConfig, ISiteRequestContext } from './siteDoors';

export type { ISiteHostConfig };

function parseCookieValue(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function resolveConfig(
  env: INativeWorkerEnv,
  fallbackOrigin: string,
  override?: ISiteHostConfig,
): Promise<ISiteHostConfig> {
  if (override) return override;
  const [authOrigin, platformOrigin, cdnOrigin, internalSecret, telemetrySecret] = await Promise.all([
    env.SECRETS.get('IDENTITY_ISSUER'),
    env.SECRETS.get('PLATFORM_ORIGIN'),
    env.SECRETS.get('CDN_PUBLIC_ORIGIN'),
    env.SECRETS.get('IDENTITY_INTERNAL_SECRET'),
    env.SECRETS.get('TELEMETRY_TOKEN_SECRET'),
  ]);
  return {
    authOrigin: authOrigin ?? fallbackOrigin,
    platformOrigin: platformOrigin ?? fallbackOrigin,
    cdnOrigin: cdnOrigin ?? fallbackOrigin,
    internalSecret: internalSecret ?? '',
    telemetrySecret: telemetrySecret ?? '',
  };
}

function withTrace(response: Response, traceId: string): Response {
  const headers = new Headers(response.headers);
  if (!headers.has(TRACE_ID_HEADER)) headers.set(TRACE_ID_HEADER, traceId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleSiteSitemap(ctx: ISiteRequestContext): Promise<Response> {
  const smRes = await invokePlatform(
    ctx,
    `/internal/site-ops/sitemap?projectId=${encodeURIComponent(ctx.project.id)}`,
  );
  const smData = await smRes.json() as { readonly patterns: readonly string[] };
  const urls = smData.patterns.map((p) => `<url><loc>${ctx.url.origin}${p}</loc></url>`).join('');
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset>${urls}</urlset>`, {
    status: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}

async function handleSiteSsr(ctx: ISiteRequestContext): Promise<Response> {
  const previewToken = parseCookieValue(ctx.request, 'mosetta-preview') ?? '';
  const renderQuery = new URLSearchParams({
    projectId: ctx.project.id,
    path: ctx.url.pathname,
    ...(previewToken ? { previewToken } : {}),
  });
  const renderRes = await invokePlatform(ctx, `/internal/site-ops/render?${renderQuery.toString()}`);
  if (renderRes.status !== 200) {
    return new Response('<!doctype html><html><body><h1>Not Found</h1></body></html>', {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const rendered = await renderRes.json() as {
    readonly preview: boolean;
    readonly pageName: string;
    readonly pattern: string;
    readonly title: string;
    readonly text: string;
  };
  let telemetryTag = '';
  if (!rendered.preview && ctx.cfg.telemetrySecret) {
    const ingestToken = await TelemetryTokenService.signIngestToken(
      {
        projectId: ctx.project.id,
        traceId: ctx.traceId,
        pageId: rendered.pageName,
        route: rendered.pattern,
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      ctx.cfg.telemetrySecret,
    );
    telemetryTag = `\n<script id="mosettaTelemetry" type="application/json">${safeTelemetryScriptJson({
      projectId: ctx.project.id,
      traceId: ctx.traceId,
      pageId: rendered.pageName,
      route: rendered.pattern,
      ingestUrl: '/__mosetta__/t',
      ingestToken,
    })}</script>`;
  }
  const html = `<!doctype html><html><head><title>${escapeHtml(rendered.title)}</title></head><body><main>${escapeHtml(rendered.text)}</main>${telemetryTag}</body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': rendered.preview ? 'private, no-store' : 'public, max-age=30',
    },
  });
}

type TSiteRouteHandler = (ctx: ISiteRequestContext) => Promise<Response>;

const EXACT_METHOD_ROUTES: Readonly<Record<string, TSiteRouteHandler>> = {
  'GET /__mosetta__/project': handleSiteProject,
  'GET /__mosetta__/preview/open': handleSitePreviewOpen,
  'POST /__mosetta__/media/list': handleSiteMediaList,
  'POST /api/server-action/extension-point': handleSiteExtensionPoint,
  'GET /sitemap.xml': handleSiteSitemap,
};

const ANY_METHOD_ROUTES: Readonly<Record<string, TSiteRouteHandler>> = {
  '/__mosetta__/members': handleSiteRbac,
  '/__mosetta__/scopes': handleSiteRbac,
  '/__mosetta__/distributions/extensions': handleSiteDistributionExtensions,
  '/__mosetta__/t': handleSiteTelemetryBeacon,
};

async function dispatchSiteRoute(ctx: ISiteRequestContext): Promise<Response> {
  const { pathname } = ctx.url;
  if (pathname.startsWith('/__mosetta__/identity/')) {
    const browserHttp = new IdentityBrowserHttp({
      origin: ctx.url.origin,
      projectId: ctx.project.id,
      authority: createSiteAuthClient(ctx.env, ctx.cfg),
    });
    const handled = await browserHttp.handle(ctx.request);
    if (handled) return handled;
  }
  if (pathname.startsWith('/__mosetta__/media/resource/') && ctx.request.method === 'GET') {
    return handleSiteMediaResource(ctx);
  }
  const handler = EXACT_METHOD_ROUTES[`${ctx.request.method} ${pathname}`] ?? ANY_METHOD_ROUTES[pathname];
  if (handler) return handler(ctx);
  return handleSiteSsr(ctx);
}

/**
 * Default shared-site host gate (`prj:*:main`) running in `mosetta-rt` V8 isolates:
 * - Browser SSO via unmodified `@mosetta/auth-service` (`IdentityBrowserHttp`)
 * - RBAC `/__mosetta__/members` & `/__mosetta__/scopes` via `@mosetta/host-platform`
 * - Private media auth guard + binary reads from `mosetta-storage`
 * - First-party signed telemetry beacons via `@mosetta/telemetry-core` (`TelemetryTokenService` + `acceptBeacon`)
 * - Preview token isolation, extensions contract, sitemap, and live SSR HTML rendering.
 */
export async function handleSiteRequest(
  request: Request,
  env: INativeWorkerEnv,
  configOverride?: ISiteHostConfig,
): Promise<Response> {
  const url = new URL(request.url);
  const traceId = request.headers.get(TRACE_ID_HEADER)?.trim() || `tr-${crypto.randomUUID()}`;
  const cfg = await resolveConfig(env, url.origin, configOverride);

  const subdomain = url.hostname.split('.')[0]?.toLowerCase() ?? '';
  if (!subdomain) {
    return withTrace(new Response('Not Found', { status: 404 }), traceId);
  }

  const lookupRes = await invokePlatform(
    { env, cfg },
    `/internal/site-ops/project?subdomain=${encodeURIComponent(subdomain)}`,
  );
  if (lookupRes.status !== 200) {
    return withTrace(new Response('Site Not Found', { status: 404 }), traceId);
  }
  const { project } = await lookupRes.json() as {
    readonly project: { readonly id: string; readonly subdomain: string };
  };
  const response = await dispatchSiteRoute({ request, url, env, cfg, project, traceId });
  return withTrace(response, traceId);
}

export default {
  fetch: handleSiteRequest,
};
