// Request-pipeline helpers for `serveDev`: principal resolution, protected routes, static assets, and sanitization.
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import { echoTranslator, handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n-host';
import { MEDIA_LIST_PATH, MEDIA_PREFIX, MEDIA_RESOURCE_PATH } from '@mosetta/content/media';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { PREVIEW_OPEN_PATH, previewOpenTarget } from '@mosetta/content/preview';
import { ProjectAccess } from '@mosetta/server-action/access';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import { DISTRIBUTIONS_PATH, readSourceMap } from '@mosetta/host-platform/dev-palettes';
import type { IDisabledExtension } from '@mosetta/core/internal';
import { DISABLED_DISTRIBUTIONS_HEADER, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions } from '@mosetta/server/factoryGate';
import { handleContent } from '@mosetta/server/devContent';
import { handleMediaUpload, MEDIA_COMPLETE_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/server/mediaUpload';
import { connectorsFromSingleOrigin } from '@mosetta/stores';
import {
  DEV_CONTENT_PROFILE,
  DEV_INFO_PATH,
  devContentContext,
  devPublicPublished,
  handleDevContentCommands,
  handleDevContentInfo,
  handleDevSiteIcon,
  hasDevSessionCookie,
} from './devContent';
import type { IDevContentPrincipal } from './devContent';
import { handleDevArchivedMedia } from './devArchivedMedia';
import { DEV_MEMBERS_PATH, DEV_SCOPES_PATH } from './devContentScopes';
import { DEV_MEMORY_REVOKE_PATH, handleDevProjectMemory } from './devMemory';
import { handleLocalPaletteRoute, paletteRequestOf } from './devPaletteWorkspace';
import { serveSandboxPublicDoc, withSandboxPublishedKeys } from './devSandbox';
import { authorizeDevRequest, managedContentEnv, rawContentWrite, verifiedDevWrite } from './devServerAuth';
import { sseReload } from './devServerSse';
import { diskGet, keyFor, serveMedia, serveObject, serveS3, stateFor, waitUnlocked } from './devServerStorage';
import { handleDevTiles } from './devServerTiles';
import {
  CONTENT_PUBLIC_PREFIX,
  CORS,
  CURRENT,
  DEV_CALLER,
  DEV_PROJECT,
  PROVIDERS_PATH,
  RELOAD_PATH,
  STATUS_PATH,
} from './devServerTypes';
import type { IDevEnv, IDevRuntimeState } from './devServerTypes';
import { sha256Hex } from './devUtils';
import { handleVirtualPublicContent } from './devVirtualWorkbench';

const withCors = (answered: Response): Response => new Response(answered.body, {
  status: answered.status,
  headers: { ...CORS, ...Object.fromEntries(answered.headers) },
});

const TWIN_MEDIA_PATHS = new Set([MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_LIST_PATH, '/__mosetta__/media/library']);
const PROTECTED_EXACT_PATHS = new Set([
  PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH, DISTRIBUTIONS_PATH, '/__mosetta__/site/icon', '/mcp',
  '/__mosetta__/content/commands', '/__mosetta__/project', DEV_INFO_PATH,
]);

function isSessionMediaRead(env: IDevEnv, reqPath: string): boolean {
  if (env.DEV_ARCHIVE && (reqPath === DEV_MEMBERS_PATH || reqPath === DEV_SCOPES_PATH || reqPath.startsWith(MEDIA_RESOURCE_PATH))) {
    return true;
  }
  return Boolean(env.DEV_TWIN && (reqPath.startsWith(MEDIA_RESOURCE_PATH) || TWIN_MEDIA_PATHS.has(reqPath)));
}

export async function resolveDevPrincipal(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState; readonly reqPath: string; readonly privatePrincipal?: IDevContentPrincipal },
): Promise<IDevContentPrincipal | null> {
  if (options.privatePrincipal) return options.privatePrincipal;
  const { env, state, reqPath } = options;
  if (isSessionMediaRead(env, reqPath)) return devContentContext(request, env, false);
  const protectedCall = PROTECTED_EXACT_PATHS.has(reqPath)
    || reqPath.startsWith('/api/server-action')
    || reqPath.startsWith('/__mosetta__/distributions/');
  if (protectedCall) {
    return devContentContext(request, env, await verifiedDevWrite(request, url, { env, state }));
  }
  const previewNavigation = request.method === 'GET'
    && (reqPath === PREVIEW_OPEN_PATH || url.searchParams.has('previewToken'));
  return previewNavigation ? devContentContext(request, env, false) : null;
}

export async function handleProtectedDevRoutes(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState; readonly reqPath: string; readonly principal: IDevContentPrincipal | null },
): Promise<Response | null> {
  const { env, state, reqPath, principal } = options;
  if (reqPath === '/v1/internal/source-map') {
    return readSourceMap(request, {
      secret: process.env.SOURCE_MAP_TOKEN,
      async readProjectMap(projectId, key) {
        if (projectId !== DEV_PROJECT || !env.FILES) return null;
        const map = await diskGet(env, `${CURRENT}/private/${key}`);
        if (map.ok) return map.text();
        await map.body?.cancel();
        return null;
      },
    });
  }
  const palette = await handleLocalPaletteRoute(request, env, { state, principal });
  if (palette) return palette;
  const memory = await handleDevProjectMemory(request, env, principal, reqPath);
  if (memory) return memory;
  const icon = await handleDevSiteIcon(request, env, principal, reqPath);
  if (icon) return icon;
  const command = await handleDevContentCommands(request, env, principal, reqPath, async (palette, version) => {
    const view = await paletteRequestOf(env, state, url.origin);
    return await view?.nativePolicy(palette, version) ?? { serverAllowed: false, needsConsent: false };
  });
  if (command) return command;
  const projectPalettes = reqPath === '/__mosetta__/project' ? await paletteRequestOf(env, state, url.origin) : undefined;
  const information = await handleDevContentInfo(request, env, principal, reqPath, projectPalettes?.disabled);
  if (information) return information;
  const devTiles = await handleDevTiles(request, url, { env, reqPath });
  if (devTiles) return devTiles;
  if (rawContentWrite(request, reqPath)) return new Response('Use typed content commands', { status: 403, headers: CORS });
  return authorizeDevRequest(request, url, { env, state, reqPath });
}

export async function handleDevFilesEndpoints(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string; readonly shutdownSignal?: AbortSignal },
): Promise<Response | null> {
  const { env, reqPath, shutdownSignal } = options;
  if (!env.FILES) return null;
  if (reqPath === RELOAD_PATH) {
    const combined = shutdownSignal && request.signal
      ? AbortSignal.any([shutdownSignal, request.signal])
      : (shutdownSignal ?? request.signal);
    return sseReload(env, combined);
  }
  if (reqPath === STATUS_PATH) {
    const headers = { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
    if (env.BUILD_STORE) return new Response(env.BUILD_STORE.statusJson(), { headers });
    const res = await diskGet(env, 'dev.json');
    return new Response(res.ok ? res.body : '{"ok":true}', { headers });
  }
  await waitUnlocked(env, shutdownSignal);
  if (reqPath === PROVIDERS_PATH) {
    return new Response(JSON.stringify(connectorsFromSingleOrigin(url.origin)), {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
    });
  }
  return null;
}

async function serveStaticAsset(request: Request, env: IDevEnv, reqPath: string): Promise<Response | null> {
  if (request.method !== 'GET') return null;
  if (reqPath.startsWith(`/${MEDIA_PREFIX}`)) {
    const media = await serveMedia(env, reqPath.slice(MEDIA_PREFIX.length + 1));
    if (media) return media;
  }
  const key = env.FILES ? keyFor(reqPath) : null;
  if (!env.FILES || !key) return null;
  const extra: Record<string, string> = {};
  if (key.startsWith('public/') && key.endsWith('.js') && !process.env.SOURCE_MAP_TOKEN) {
    const rel = key.slice('public/'.length);
    const map = await diskGet(env, `${CURRENT}/private/${rel}.map`);
    if (map.ok) extra.SourceMap = `/private/${rel.split('/').map(encodeURIComponent).join('/')}.map`;
    await map.arrayBuffer();
  }
  return serveObject(env, key, { request, extraHeaders: extra });
}

async function serveManagedPublishedIndex(request: Request, env: IDevEnv, reqPath: string): Promise<Response | null> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || reqPath !== CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX || request.method !== 'GET') {
    return null;
  }
  const body = JSON.stringify(withSandboxPublishedKeys(stateFor(env), await devPublicPublished(env)));
  const etag = `"${await sha256Hex(body)}"`;
  const headers = { ...CORS, ETag: etag, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
  const unchanged = request.headers.get('if-none-match') === etag;
  return new Response(unchanged ? null : body, { status: unchanged ? 304 : 200, headers });
}

async function handleMediaOrTwinRoutes(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly principal: IDevContentPrincipal | null },
): Promise<Response | null> {
  const { env, principal } = options;
  if (env.DEV_TWIN) {
    const twinReply = await env.DEV_TWIN.handleRoute(request, url, { principal, expectedRoot: env.DEV_CONTENT_ROOT });
    if (twinReply) return twinReply;
  }
  if (url.pathname === MEDIA_UPLOAD_PATH || url.pathname === MEDIA_COMPLETE_PATH) {
    return withCors(await handleMediaUpload(request, null));
  }
  return handleDevArchivedMedia(request, env, principal);
}

export async function handleStaticAndContentRoutes(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string; readonly principal: IDevContentPrincipal | null },
): Promise<Response | null> {
  const { env, reqPath, principal } = options;
  const s3 = await serveS3(request, url, { env, reqPath });
  if (s3) return s3;
  if (reqPath === TRANSLATE_PATH) return withCors(await handleTranslate(request, echoTranslator));
  if (reqPath === PREVIEW_OPEN_PATH) {
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && !principal) return new Response('Local session required', { status: 403 });
    const target = previewOpenTarget(url);
    return target ? Response.redirect(target.toString(), 302) : new Response('preview: previewToken and path, please', { status: 400 });
  }
  const handled = await handleMediaOrTwinRoutes(request, url, { env, principal })
    ?? await serveStaticAsset(request, env, reqPath)
    ?? await serveManagedPublishedIndex(request, env, reqPath)
    ?? serveSandboxPublicDoc(stateFor(env), reqPath);
  if (handled) return handled;
  const contentEnv = managedContentEnv(env);
  const virtualContent = await handleVirtualPublicContent(request, { env, contentEnv, reqPath });
  return virtualContent ?? handleContent(request, url, contentEnv, reqPath);
}

export function sanitizeForwardRequest(...[request, principal, disabled, scopeIds = ['common'], extensions]: [
  request: Request, principal: IDevContentPrincipal | null, disabled?: readonly string[], scopeIds?: readonly string[], extensions?: readonly IDisabledExtension[],
]): Request {
  const headers = new Headers(request.headers);
  headers.delete(DISABLED_EXTENSIONS_HEADER);
  if (extensions?.length) headers.set(DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions(extensions));
  headers.delete(DISABLED_DISTRIBUTIONS_HEADER);
  if (disabled?.length) headers.set(DISABLED_DISTRIBUTIONS_HEADER, disabled.join(','));
  headers.delete(IDENTITY_HEADER);
  headers.delete(DRAFT_ACCESS_HEADER);
  if (principal) {
    headers.delete('authorization');
    headers.delete('x-amz-security-token');
    const may = [...scopeIds, '*'].map((scopeId) => ({ projectId: 'dev', permission: '*', scopeId }));
    headers.set(IDENTITY_HEADER, JSON.stringify({ ...JSON.parse(DEV_CALLER) as object, may }));
    headers.set(DRAFT_ACCESS_HEADER, '1');
  }
  headers.delete(SERVICE_CALL_HEADER);
  headers.delete(BLOCK_GIVEN_HEADER);
  const safeUrl = new URL(request.url);
  if (principal) {
    for (const name of [...safeUrl.searchParams.keys()]) {
      if (name.toLowerCase().startsWith('x-amz-')) safeUrl.searchParams.delete(name);
    }
  }
  const init: RequestInit & { duplex?: 'half' } = { headers };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') init.duplex = 'half';
  return ProjectAccess.withContext(
    new Request(safeUrl, new Request(request, init)),
    { projectId: 'dev', scopeIds: principal ? scopeIds : [] },
  );
}

export async function needsWorkbenchLoginGuide(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string },
): Promise<boolean> {
  const { env, reqPath } = options;
  if (request.method !== 'GET' || env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return false;
  if (reqPath !== '/workbench' && !reqPath.startsWith('/workbench/')) return false;
  if (!(request.headers.get('accept') ?? '').includes('text/html') || url.searchParams.has('__mosetta_doc')) return false;
  return !(await hasDevSessionCookie(request, env));
}
