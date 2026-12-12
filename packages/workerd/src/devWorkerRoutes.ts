import { echoTranslator, handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n-host';
import { MEDIA_PREFIX } from '@mosetta/content/media';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { PREVIEW_OPEN_PATH, previewOpenTarget } from '@mosetta/content/preview';
import { ProjectAccess } from '@mosetta/server-action/access';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import { handleContent } from '@mosetta/server/devContent';
import { handleMediaUpload, MEDIA_COMPLETE_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/server/mediaUpload';
import { connectorsFromSingleOrigin } from '@mosetta/stores';
import { devPublicPublished } from './devContentRoutes';
import { DEV_CONTENT_PROFILE } from './devContentTypes';
import type { IDevContentPrincipal } from './devContentTypes';
import { quotedSha256 } from './devShared';
import {
  CONTENT_PUBLIC_PREFIX,
  CORS_HEADERS,
  managedContentEnv,
  PROVIDERS_PATH,
  RELOAD_PATH,
  STATUS_PATH,
  withCorsHeaders,
} from './devWorkerAuth';
import type { IDevEnv } from './devWorkerAuth';
import { sseReload } from './devWorkerReload';
import { CURRENT_GENERATION, diskGet, keyFor, serveMedia, serveObject, waitUnlocked } from './devWorkerStorage';

/** who calls on dev: the developer at the machine, an editor of the project (as the platform says it) */
const DEV_CALLER = JSON.stringify({
  id: 'developer',
  via: 'dev',
  login: 'developer',
  may: [{ projectId: 'dev', permission: '*', scopeId: 'common' }],
});

export async function handleDevFilesOverlay(env: IDevEnv, url: URL, path: string): Promise<Response | null> {
  if (!env.FILES) return null;
  // SSE is held by us: the connection is long-lived, the lock does not apply to it
  if (path === RELOAD_PATH) return sseReload(env);
  // build status for the error overlay ANSWERS DURING A REBUILD TOO
  if (path === STATUS_PATH) {
    const res = await diskGet(env, 'dev.json');
    return new Response(res.ok ? res.body : '{"ok":true}', {
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
    });
  }
  // a rebuild is in progress — every OTHER request waits for it to finish
  await waitUnlocked(env);
  if (path === PROVIDERS_PATH) {
    return new Response(JSON.stringify(connectorsFromSingleOrigin(url.origin)), {
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
    });
  }
  return null;
}

export async function handleAuxiliaryRoutes(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly principal: IDevContentPrincipal | null;
  readonly path: string;
}): Promise<Response | null> {
  const { request, url, env, principal, path } = options;
  if (path === TRANSLATE_PATH) {
    return withCorsHeaders(await handleTranslate(request, echoTranslator));
  }
  if (path === PREVIEW_OPEN_PATH) {
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && !principal) {
      return new Response('Local session required', { status: 403 });
    }
    const target = previewOpenTarget(url);
    return target ? Response.redirect(target.toString(), 302) : new Response('preview: previewToken and path, please', { status: 400 });
  }
  if (url.pathname === MEDIA_UPLOAD_PATH || url.pathname === MEDIA_COMPLETE_PATH) {
    return withCorsHeaders(await handleMediaUpload(request, null));
  }
  if (request.method === 'GET' && path.startsWith(`/${MEDIA_PREFIX}`)) {
    return serveMedia(env, path.slice(MEDIA_PREFIX.length + 1));
  }
  return null;
}

export async function handleStaticAndContent(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly path: string;
}): Promise<Response | null> {
  const { request, url, env, path } = options;
  const key = env.FILES ? keyFor(path) : null;
  if (env.FILES && key && request.method === 'GET') {
    const extra: Record<string, string> = {};
    if (key.startsWith('public/') && key.endsWith('.js')) {
      const rel = key.slice('public/'.length);
      const map = await diskGet(env, `${CURRENT_GENERATION}/private/${rel}.map`);
      if (map.ok) extra.SourceMap = `/private/${rel.split('/').map(encodeURIComponent).join('/')}.map`;
      await map.arrayBuffer();
    }
    const hit = await serveObject({ env, key, request, extraHeaders: extra });
    if (hit) return hit;
  }
  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && path === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && request.method === 'GET') {
    const body = JSON.stringify(await devPublicPublished(env));
    const etag = await quotedSha256(body);
    const headers = { ...CORS_HEADERS, ETag: etag, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
    const matched = request.headers.get('if-none-match') === etag;
    return new Response(matched ? null : body, { status: matched ? 304 : 200, headers });
  }
  return handleContent(request, url, managedContentEnv(env), path);
}

export function sanitizeRenderRequest(request: Request, principal: IDevContentPrincipal | null): Request {
  const headers = new Headers(request.headers);
  headers.delete(IDENTITY_HEADER);
  headers.delete(DRAFT_ACCESS_HEADER);
  if (principal) {
    headers.delete('authorization');
    headers.delete('x-amz-security-token');
    headers.set(IDENTITY_HEADER, DEV_CALLER);
    headers.set(DRAFT_ACCESS_HEADER, '1');
  }
  // the hosts' words about services: no browser says them
  headers.delete(SERVICE_CALL_HEADER);
  headers.delete(BLOCK_GIVEN_HEADER);
  const safeUrl = new URL(request.url);
  if (principal) {
    for (const name of [...safeUrl.searchParams.keys()]) {
      if (name.toLowerCase().startsWith('x-amz-')) safeUrl.searchParams.delete(name);
    }
  }
  return ProjectAccess.withContext(new Request(safeUrl, new Request(request, { headers })), {
    projectId: 'dev',
    scopeIds: principal ? ['common'] : [],
  });
}
