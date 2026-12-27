import { IdentityBrowserHttp, hostResourceMetadata } from '@mosetta/auth-service';
import {
  ProjectAuthorizationHttp,
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '@mosetta/host-platform';
import type { IProjectAuthorizationBinding } from '@mosetta/host-platform';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import {
  CABINET_PROJECTS_MODULE,
  NATIVE_STORE_ENDPOINT,
  nativeStoreProviders,
} from '../nativeSchema';
import { createNativeSqlDatabase, createNativeStoreFetch } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';
import { createAuthBinding, handleCabinetAction, handleSiteSecrets } from './platformCabinet';
import type { IPlatformConfig, IPlatformRequestContext } from './platformCabinet';
import { handleInternalSiteOps } from './platformSiteOps';

async function loadPlatformConfig(env: INativeWorkerEnv, fallbackOrigin: string): Promise<IPlatformConfig> {
  const [
    authOrigin,
    apiOrigin,
    codeOrigin,
    platformOrigin,
    platformDomain,
    projectsDomain,
    internalSecret,
    secretsKek,
  ] = await Promise.all([
    env.SECRETS.get('IDENTITY_ISSUER'),
    env.SECRETS.get('API_ORIGIN'),
    env.SECRETS.get('CODE_ORIGIN'),
    env.SECRETS.get('PLATFORM_ORIGIN'),
    env.SECRETS.get('PLATFORM_DOMAIN'),
    env.SECRETS.get('PROJECTS_DOMAIN'),
    env.SECRETS.get('IDENTITY_INTERNAL_SECRET'),
    env.SECRETS.get('SECRETS_KEK'),
  ]);
  const fallbackHost = new URL(fallbackOrigin).hostname;
  return {
    authOrigin: authOrigin ?? fallbackOrigin,
    apiOrigin: apiOrigin ?? fallbackOrigin,
    codeOrigin: codeOrigin ?? fallbackOrigin,
    platformOrigin: platformOrigin ?? fallbackOrigin,
    platformDomain: platformDomain ?? fallbackHost,
    projectsDomain: projectsDomain ?? fallbackHost,
    internalSecret: internalSecret ?? '',
    secretsKek: secretsKek ?? internalSecret ?? 'mosetta-native-kek',
  };
}

function createProjectAuthorizationBinding(
  db: ISqlDatabase,
  env: INativeWorkerEnv,
  cfg: IPlatformConfig,
): IProjectAuthorizationBinding {
  const registry = new SqlRegistry(db);
  const storeFetch = createNativeStoreFetch(env.STORE, NATIVE_STORE_ENDPOINT);
  const catalogues = new ProjectPermissionCatalogues(storeFetch, Date.now, 0);
  const providers = (project: IProjectRecord) => nativeStoreProviders(project, NATIVE_STORE_ENDPOINT);
  const accountCreate = {
    async isHuman(personId: string): Promise<boolean> {
      const row = await db
        .prepare('SELECT 1 AS ok FROM identities WHERE user_id = ? AND subject IS NOT NULL LIMIT 1')
        .bind(personId)
        .first<{ ok: number }>();
      return Boolean(row?.ok);
    },
  };
  const authz = new RegistryProjectAuthorization(registry, providers, catalogues, Date.now, accountCreate);
  const consent = new RegistryIdentityConsent(
    registry,
    providers,
    catalogues,
    {
      projectsDomain: cfg.projectsDomain,
      platformDomain: cfg.platformDomain,
      cabinetOrigin: cfg.platformOrigin,
    },
    accountCreate,
  );
  return {
    mutationSnapshot: (personId, projectId) => authz.read(personId, projectId, true),
    snapshot: (personId, projectId, fresh) => authz.read(personId, projectId, fresh),
    consentTemplates: (personId, resource) => consent.templates(personId, resource),
    browserOrigin: (origin, projectId) => consent.browser(origin, projectId),
  };
}

async function handlePlatformStatus(ctx: IPlatformRequestContext): Promise<Response> {
  const registry = new SqlRegistry(ctx.db);
  const subdomain = ctx.url.searchParams.get('subdomain')?.trim();
  const lookup = subdomain ? await registry.bySubdomain(subdomain) : null;
  const countRow = await ctx.db.prepare('SELECT COUNT(*) AS count FROM projects').first<{ count: number }>();
  return Response.json({
    ok: true,
    role: 'sys:platform',
    origin: ctx.url.origin,
    authOrigin: ctx.cfg.authOrigin,
    apiOrigin: ctx.cfg.apiOrigin,
    codeOrigin: ctx.cfg.codeOrigin,
    projectCount: Number(countRow?.count ?? 0),
    ...(lookup ? { project: { id: lookup.id, subdomain: lookup.subdomain, status: lookup.status } } : {}),
  });
}

function renderPlatformShell(cfg: IPlatformConfig): Response {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Mosetta Platform</title></head>',
    `<body data-role="sys:platform" data-api="${cfg.apiOrigin}" data-auth="${cfg.authOrigin}" data-code="${cfg.codeOrigin}">`,
    '<main><h1>Mosetta Platform</h1></main>',
    '</body></html>',
  ].join('');
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function handlePublicGet(ctx: IPlatformRequestContext): Promise<Response> | Response | null {
  if (ctx.request.method !== 'GET') return null;
  const { pathname } = ctx.url;
  if (pathname === '/.well-known/oauth-protected-resource') {
    return hostResourceMetadata(ctx.request, ctx.cfg.authOrigin) ?? Response.json({ ok: false }, { status: 404 });
  }
  if (pathname === '/__mosetta_platform_status__') return handlePlatformStatus(ctx);
  if (pathname === '/robots.txt') {
    return new Response('User-agent: *\nAllow: /\n', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  if (pathname === '/sitemap.xml') {
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${ctx.url.origin}/</loc></url></urlset>`,
      { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8' } },
    );
  }
  if (pathname === '/' || pathname === '/index.html') return renderPlatformShell(ctx.cfg);
  if (pathname === '/api/server-action/') {
    return Response.json({
      modules: [{ id: CABINET_PROJECTS_MODULE, actions: ['myAccount', 'createSite', 'removeSite'] }],
    });
  }
  return null;
}

/**
 * System role `sys:platform` — runs unmodified `@mosetta/host-platform` (`ProjectAuthorizationHttp`,
 * `RegistryProjectAuthorization`, `RegistryIdentityConsent`, `handleMembers`, `handleScopes`),
 * `@mosetta/auth-service` (`IdentityBrowserHttp`, `AuthHttpClient`), and `@mosetta/tenancy`
 * (`SqlRegistry`) inside a `PoolClass::System` V8 isolate over zero-hop `mosetta-sql`.
 */
export async function handlePlatformRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const db = createNativeSqlDatabase(env.DATABASE);
  const cfg = await loadPlatformConfig(env, url.origin);
  const ctx: IPlatformRequestContext = { request, url, env, db, cfg };

  if (url.pathname.startsWith('/internal/project-authorization')) {
    const authzHttp = new ProjectAuthorizationHttp(
      createProjectAuthorizationBinding(db, env, cfg),
      cfg.internalSecret,
    );
    const handled = await authzHttp.handle(request);
    if (handled) return handled;
  }

  const siteOp = await handleInternalSiteOps(ctx);
  if (siteOp) return siteOp;

  if (url.pathname.startsWith('/__mosetta__/identity/')) {
    const browserHttp = new IdentityBrowserHttp({
      origin: url.origin,
      authority: createAuthBinding(env, cfg),
    });
    const handled = await browserHttp.handle(request);
    if (handled) return handled;
  }

  const publicReply = await handlePublicGet(ctx);
  if (publicReply) return publicReply;

  const actionPrefix = `/api/server-action/${CABINET_PROJECTS_MODULE}/`;
  if (request.method === 'POST' && url.pathname.startsWith(actionPrefix)) {
    return handleCabinetAction(ctx, url.pathname.slice(actionPrefix.length));
  }

  const secretsMatch = /^\/__mosetta__\/sites\/([a-z0-9-]+)\/secrets$/.exec(url.pathname);
  if (secretsMatch) return handleSiteSecrets(ctx, secretsMatch[1]);

  return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

export default {
  fetch: handlePlatformRequest,
};
