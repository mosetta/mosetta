/** Public resource metadata has no identity consumer, registry or RPC dependency. */
export const HOST_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

export function isHostResourceMetadata(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return path === HOST_RESOURCE_METADATA_PATH || path === HOST_RESOURCE_METADATA_PATH + '/mcp';
}

export function hostResourceMetadata(request: Request, issuer: string | null): Response | null {
  if (!isHostResourceMetadata(request)) return null;
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
  const status = issuer ? 200 : 500;
  const body = issuer ? { resource: new URL(request.url).origin + '/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'] }
    : { error: { code: 'INVALID_CONFIG' } };
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), { status, headers: {
    'content-type': 'application/json; charset=utf-8', 'cache-control': issuer ? 'public, max-age=300' : 'no-store',
  } });
}
