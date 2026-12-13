import { isAllowedMediaType, MEDIA_RESOURCE_PATH, parseMediaReference } from '@mosetta/content/media';
import type { IDevArchivedMedia } from '@mosetta/host-platform/site-archive';
import type { IDevContentPrincipal } from './devContent';
import { isDevScope } from './devContentScopes';
import type { IDevEnv } from './devServerTypes';

const noCache = { 'cache-control': 'private, no-store' };

function localSession(principal: IDevContentPrincipal | null, env: IDevEnv): boolean {
  // The host resolves the browser cookie or trusted callback. A synthetic inventory principal is never a session.
  return Boolean(principal && principal.root === env.DEV_CONTENT_ROOT
    && /^[a-f0-9]{64}$/.test(principal.session) && principal.expiresAtMs > Date.now());
}

async function mediaResponse(
  file: Response,
  asset: IDevArchivedMedia,
  head: boolean,
): Promise<Response> {
  const size = String(asset.size);
  if (!file.ok || file.headers.get('content-length') !== size || (!head && !file.body)) {
    await file.body?.cancel();
    return new Response(null, { status: file.status === 404 ? 404 : 503, headers: noCache });
  }
  const headers = new Headers({
    'cache-control': asset.isPublic ? 'public, max-age=60' : noCache['cache-control'],
    'content-type': asset.contentType,
    'content-length': size,
    'x-content-type-options': 'nosniff',
  });
  if (asset.isPublic) headers.set('access-control-allow-origin', '*');
  else headers.set('cross-origin-resource-policy', 'same-origin');
  return new Response(file.body, { headers });
}

/** Serves the original canonical media tuple against the local archive's read-only media directory. */
export async function handleDevArchivedMedia(
  request: Request,
  env: IDevEnv,
  principal: IDevContentPrincipal | null,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const archive = env.DEV_ARCHIVE;
  if (!archive || !pathname.startsWith(MEDIA_RESOURCE_PATH)) return null;
  const target = parseMediaReference(pathname);
  const disk = env.DEV_ARCHIVE_MEDIA;
  const asset = target && archive.managedMedia.find(({ resourceId }) => resourceId === target.resourceId);
  if (!target || !asset || asset.incarnation !== target.incarnation || !disk || !isAllowedMediaType(asset.contentType)) {
    return new Response(null, { status: 404, headers: noCache });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...noCache, allow: 'GET, HEAD' } });
  }
  if (!asset.isPublic) {
    if (!localSession(principal, env)) return new Response(null, { status: 401, headers: noCache });
    if (!isDevScope(env, asset.scopeId)) return new Response(null, { status: 403, headers: noCache });
  }

  const file = await disk.fetch(`http://archive-media/${target.resourceId}`, { method: request.method });
  return mediaResponse(file, asset, request.method === 'HEAD');
}
