import { hostResourceMetadata } from '@mosetta/auth-service';
import { SqlRegistry } from '@mosetta/tenancy';
import { createNativeSqlDatabase } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';

interface IPlatformOrigins {
  readonly authOrigin: string;
  readonly apiOrigin: string;
  readonly codeOrigin: string;
}

async function handlePlatformStatus(
  url: URL,
  env: INativeWorkerEnv,
  origins: IPlatformOrigins,
): Promise<Response> {
  const db = createNativeSqlDatabase(env.DATABASE);
  const registry = new SqlRegistry(db);
  const subdomain = url.searchParams.get('subdomain')?.trim();
  const lookup = subdomain ? await registry.bySubdomain(subdomain) : null;
  const countRow = await db.prepare('SELECT COUNT(*) AS count FROM projects').first<{ count: number }>();
  return Response.json({
    ok: true,
    role: 'sys:platform',
    origin: url.origin,
    ...origins,
    projectCount: Number(countRow?.count ?? 0),
    ...(lookup ? { project: { id: lookup.id, subdomain: lookup.subdomain, status: lookup.status } } : {}),
  });
}

function renderPlatformShell(origins: IPlatformOrigins): Response {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Mosetta Platform</title></head>',
    `<body data-role="sys:platform" data-api="${origins.apiOrigin}" data-auth="${origins.authOrigin}" data-code="${origins.codeOrigin}">`,
    '<main><h1>Mosetta Platform</h1></main>',
    '</body></html>',
  ].join('');
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * System role `sys:platform` — serves the platform cabinet front door and project registry
 * metadata inside a `PoolClass::System` V8 isolate over zero-hop `mosetta-sql`.
 */
export async function handlePlatformRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const origins: IPlatformOrigins = {
    authOrigin: (await env.SECRETS.get('IDENTITY_ISSUER')) ?? url.origin,
    apiOrigin: (await env.SECRETS.get('API_ORIGIN')) ?? url.origin,
    codeOrigin: (await env.SECRETS.get('CODE_ORIGIN')) ?? url.origin,
  };

  if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    return hostResourceMetadata(request, origins.authOrigin) ?? Response.json({ ok: false }, { status: 404 });
  }
  if (request.method === 'GET' && url.pathname === '/__mosetta_platform_status__') {
    return handlePlatformStatus(url, env, origins);
  }
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return renderPlatformShell(origins);
  }
  return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

export default {
  fetch: handlePlatformRequest,
};
