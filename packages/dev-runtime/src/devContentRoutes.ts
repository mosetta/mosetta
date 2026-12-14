import { DISTRIBUTIONS_PATH } from '@mosetta/host-platform/dev-palettes';
// HTTP route handlers and session-cookie helpers for managed-local content.
import { parsePublishedKey } from '@mosetta/content/paths';
import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import { SITE_ICON_COMMAND_PATH, siteIconAskOf } from '@mosetta/content/siteIconMutations';
import { DEV_SESSION_COOKIE } from '@mosetta/server-action/core';
import { DEV_CONTENT_PROFILE } from './devContentProject';
import { DEV_MEMBERS_PATH, DEV_SCOPES_PATH, devSiteAllowances, handleDevScopeCatalogue, LOCAL_DEVELOPER } from './devContentScopes';
import type { IDevContentEnv, IDevContentPrincipal, TDevContentCommand } from './devContentProject';
import {
  devContentCallbackRequest,
  devContentExecution,
  devManagedList,
  devManagedListFor,
  devManagedRead,
  devManagedReadFor,
  devPreviewTarget,
  devPublicPublished,
  requireDevContentProject,
  verifyDevContentPrincipal,
} from './devContentReads';
import { DEV_NATIVE_PALETTE_ACTIONS, handleDevNativePalettePages } from './devNativePalettePages';
import type { TDevNativePalettePolicy } from './devNativePalettePages';
import { extractSingleCookie, noStoreJson, readBoundedStream } from './devUtils';
import { DevContentFailure, IntersectionLimitError } from './errors';
import { formatLimitDiagnostic } from './limits';

export {
  DEV_CONTENT_PROFILE,
  devContentCallbackRequest,
  devContentExecution,
  devManagedList,
  devManagedListFor,
  devManagedRead,
  devManagedReadFor,
  devPreviewTarget,
  devPublicPublished,
  requireDevContentProject,
  verifyDevContentPrincipal,
};
export const DEV_CONTENT_BOOTSTRAP_PATH = '/__mosetta__/dev/session';
export const DEV_INFO_PATH = '/__mosetta__/dev/info';
export const DEV_TILES_PATH = '/__mosetta_dev__/tiles';
export const DEV_CONTENT_COOKIE = DEV_SESSION_COOKIE;

const ACTIONS = new Set(['publishedPrefabs', 'create', 'fork', 'save', 'discard', 'publish', 'delete', 'move', 'managedDetach', 'managedCopy']);

export function devContentFailure(error: unknown): Response {
  if (error instanceof IntersectionLimitError) {
    return new Response(formatLimitDiagnostic(error), {
      status: error.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-mosetta-limit-code': error.code,
        'cache-control': 'no-store',
      },
    });
  }
  return error instanceof DevContentFailure
    ? noStoreJson(error.status, { error: { code: error.code } })
    : noStoreJson(503, { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } });
}

export function devContentContext(request: Request, env: IDevContentEnv, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return Promise.resolve(null);
  if (!verifiedWrite && (request.headers.has('authorization') || new URL(request.url).searchParams.has('X-Amz-Signature'))) {
    return Promise.resolve(null);
  }
  const browserRead = ['GET', 'HEAD'].includes(request.method)
    && !request.headers.has('origin')
    && request.headers.get('sec-fetch-site') === 'same-origin';
  if (!verifiedWrite && request.headers.get('origin') !== new URL(request.url).origin && !browserRead) {
    return Promise.resolve(null);
  }
  const cookie = extractSingleCookie(request, DEV_CONTENT_COOKIE);
  if (!verifiedWrite && !cookie) return Promise.resolve(null);
  return requireDevContentProject(env).context(cookie, verifiedWrite);
}

/**
 * Checks whether a safe browser navigation (`GET`/`HEAD`) carries a valid local developer session
 * cookie. Never grants write authority to any isolate.
 */
export async function hasDevSessionCookie(request: Request, env: IDevContentEnv): Promise<boolean> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return false;
  if ((await devContentContext(request, env, false)) !== null) return true;
  if (!['GET', 'HEAD'].includes(request.method)) return false;
  const url = new URL(request.url);
  if (request.headers.has('authorization') || url.searchParams.has('X-Amz-Signature')) return false;
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== url.origin) return false;
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const cookie = extractSingleCookie(request, DEV_CONTENT_COOKIE);
  return cookie ? (await requireDevContentProject(env).context(cookie, false)) !== null : false;
}

export async function handleDevContentBootstrap(request: Request, env: IDevContentEnv, reqPath: string): Promise<Response | null> {
  if (reqPath !== DEV_CONTENT_BOOTSTRAP_PATH) return null;
  try {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== new URL(env.DEFAULT_PROVIDER_ORIGIN!).origin || url.searchParams.size !== 1) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
    const result = await requireDevContentProject(env).bootstrap(url.searchParams.get('key') ?? '');
    if ('error' in result) return noStoreJson(result.error.status, { error: { code: result.error.code } });
    return new Response(null, {
      status: 303,
      headers: {
        location: '/workbench',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${DEV_CONTENT_COOKIE}=${result.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${url.protocol === 'https:' ? '; Secure' : ''}`,
      },
    });
  } catch (error) {
    // fallback: map typed/limit errors via devContentFailure.
    return devContentFailure(error);
  }
}

function contentCommandOf(text: string): { action: string; input: Record<string, unknown> } {
  const command = JSON.parse(text) as { action?: string; input?: Record<string, unknown> } | null;
  if (!command?.action || Object.keys(command).some((key) => key !== 'action' && key !== 'input') || !command.input || typeof command.input !== 'object') {
    throw new DevContentFailure(400, 'INVALID_REQUEST');
  }
  return { action: command.action, input: command.input };
}

export async function handleDevContentCommands(
  ...[request, env, principal, reqPath, palettePolicy]: [
    request: Request,
    env: IDevContentEnv,
    principal: IDevContentPrincipal | null,
    path: string,
    palettePolicy?: TDevNativePalettePolicy,
  ]
): Promise<Response | null> {
  if (reqPath !== CONTENT_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    if (request.method !== 'POST') return noStoreJson(405, { error: { code: 'METHOD' } });
    if (new URL(request.url).search || Number(request.headers.get('content-length') ?? 0) > 16 * 1024 * 1024) {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 16 * 1024 * 1024) return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
    const command = contentCommandOf(text);
    if (DEV_NATIVE_PALETTE_ACTIONS.has(command.action)) return await handleDevNativePalettePages({
      env, principal, origin: new URL(request.url).origin, action: command.action, input: command.input, policy: palettePolicy,
    });
    if (!ACTIONS.has(command.action)) throw new DevContentFailure(400, 'INVALID_REQUEST');
    const reply = await requireDevContentProject(env).command(principal, command as TDevContentCommand);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: map typed/limit errors via devContentFailure.
    return devContentFailure(error);
  }
}

async function devProjectInfo(
  request: Request,
  env: IDevContentEnv,
  { principal, disabledDistributions }: { readonly principal: IDevContentPrincipal | null; readonly disabledDistributions?: readonly string[] },
): Promise<Response> {
  const url = new URL(request.url);
  const pages = principal ? (await devPublicPublished(env)).map(parsePublishedKey).filter((page) => page !== null) : [];
  return noStoreJson(200, {
    host: url.host,
    publicOrigin: url.origin,
    workbench: '/workbench',
    pages,
    signedIn: principal ? LOCAL_DEVELOPER : null,
    editor: principal !== null,
    may: principal ? devSiteAllowances(env) : [],
    authOrigin: null,
    disabledDistributions: disabledDistributions ?? env.DEV_ARCHIVE?.disabledDistributions ?? [],
    capabilities: { scopes: DEV_SCOPES_PATH,
      ...(env.DEV_ARCHIVE ? { members: DEV_MEMBERS_PATH } : {}),
      ...(disabledDistributions ? { palettes: DISTRIBUTIONS_PATH } : {}),
    },
    icon: null,
  });
}

export async function handleDevContentInfo(
  ...[request, env, principal, reqPath, disabledDistributions]: [
    request: Request,
    env: IDevContentEnv,
    principal: IDevContentPrincipal | null,
    path: string,
    disabledDistributions?: readonly string[],
  ]
): Promise<Response | null> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return null;
  const catalogue = handleDevScopeCatalogue(request, env, { authorized: principal !== null, path: reqPath });
  if (catalogue) return catalogue;
  if (reqPath !== '/__mosetta__/project' && reqPath !== DEV_INFO_PATH) return null;
  if (request.method !== 'GET') return noStoreJson(405, { error: { code: 'METHOD' } });
  if (reqPath === DEV_INFO_PATH) {
    return noStoreJson(200, principal && env.DEV_APP_ROOT
      ? { devTools: { createTile: DEV_TILES_PATH, projectRoot: env.DEV_APP_ROOT } }
      : {});
  }
  return await devProjectInfo(request, env, { principal, disabledDistributions });
}

/** The dev server selects a real WRITE principal; HTTP identity metadata never selects one. */
export async function handleDevSiteIcon(
  ...[request, env, principal, reqPath]: [
    request: Request,
    env: IDevContentEnv,
    principal: IDevContentPrincipal | null,
    path: string,
  ]
): Promise<Response | null> {
  if (reqPath !== SITE_ICON_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    if (request.method !== 'POST' || new URL(request.url).search) throw new DevContentFailure(400, 'INVALID_REQUEST');
    if (request.headers.has('cookie') && request.headers.get('origin') !== new URL(request.url).origin) {
      throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const bytes = await readBoundedStream(request.body, 450_000);
    if (bytes === null) throw new DevContentFailure(413, 'TOO_LARGE');
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const ask = siteIconAskOf(input);
    if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
    const reply = await requireDevContentProject(env).icon(principal, ask);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: map typed/limit errors via devContentFailure.
    return devContentFailure(error);
  }
}
