import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget } from '@mosetta/content';
import { SITE_ICON_COMMAND_PATH, siteIconAskOf } from '@mosetta/content/siteIconMutations';
import {
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER,
  SERVICE_CALL_HEADER,
  SITE_HEADER,
} from '@mosetta/server-action/core';
import type { TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { DevContentProject } from './devContentProject';
import {
  DEV_CONTENT_ACTIONS,
  DEV_CONTENT_BOOTSTRAP_PATH,
  DEV_CONTENT_COOKIE,
  DEV_CONTENT_PROFILE,
} from './devContentTypes';
import type {
  IDevContentCallbackProps,
  IDevContentEnv,
  IDevContentPrincipal,
  IDevManagedListItem,
  IDevManagedStoreListItem,
  TDevContentCommand,
} from './devContentTypes';
import { decodeUtf8, isHex64, noStoreJson, readBoundedStream, utf8ByteLength } from './devShared';
import { devContentFailure, DevContentFailure } from './errors';

const MAX_COMMAND_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ICON_BODY_BYTES = 450_000;
const CALLBACK_POST_PATHS = new Set([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH]);
const CALLBACK_GET_PATHS = new Set(['/__mosetta__/project', '/__mosetta__/scopes', '/__mosetta__/preview/open']);
const CALLBACK_ACTION_METHODS = new Set(['GET', 'POST', 'HEAD']);
const STRIPPED_CALLBACK_HEADERS = [
  IDENTITY_HEADER,
  SERVICE_CALL_HEADER,
  SITE_HEADER,
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  PUBLISH_TARGET_HEADER,
  'x-mosetta-project-access',
  'x-mosetta-vouched',
  'x-mosetta-service-site',
  'x-mosetta-service-person',
  'x-mosetta-service-block',
  'x-mosetta-service-code',
];

function devProjectOf(env: IDevContentEnv): DevContentProject {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
  }
  return env.DEV_CONTENT_PROJECT.get(env.DEV_CONTENT_PROJECT.idFromName(env.DEV_CONTENT_ROOT));
}

export async function devContentContext(
  request: Request,
  env: IDevContentEnv,
  verifiedWrite: boolean,
): Promise<IDevContentPrincipal | null> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return null;
  const url = new URL(request.url);
  if (!verifiedWrite && (request.headers.has('authorization') || url.searchParams.has('X-Amz-Signature'))) return null;
  const browserRead = (request.method === 'GET' || request.method === 'HEAD')
    && !request.headers.has('origin')
    && request.headers.get('sec-fetch-site') === 'same-origin';
  if (!verifiedWrite && request.headers.get('origin') !== url.origin && !browserRead) return null;
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((one) => one.trim())
    .filter((one) => one.startsWith(`${DEV_CONTENT_COOKIE}=`));
  const cookie = values.length === 1 ? values[0].slice(DEV_CONTENT_COOKIE.length + 1) : null;
  if (!verifiedWrite && !cookie) return null;
  return devProjectOf(env).context(cookie, verifiedWrite);
}

export async function handleDevContentBootstrap(
  request: Request,
  env: IDevContentEnv,
  path: string,
): Promise<Response | null> {
  if (path !== DEV_CONTENT_BOOTSTRAP_PATH) return null;
  try {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== new URL(env.DEFAULT_PROVIDER_ORIGIN!).origin || url.searchParams.size !== 1) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
    const result = await devProjectOf(env).bootstrap(url.searchParams.get('key') ?? '');
    if ('error' in result) return noStoreJson(result.error.status, { error: { code: result.error.code } });
    const secure = url.protocol === 'https:' ? '; Secure' : '';
    return new Response(null, {
      status: 303,
      headers: {
        location: '/workbench',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${DEV_CONTENT_COOKIE}=${result.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}`,
      },
    });
  } catch (error) {
    // fallback: translate bootstrap validation or actor errors into wire JSON
    return devContentFailure(error);
  }
}

export async function handleDevContentCommands(
  ...[request, env, principal, path]: [request: Request, env: IDevContentEnv, principal: IDevContentPrincipal | null, path: string]
): Promise<Response | null> {
  if (path !== CONTENT_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    if (request.method !== 'POST') return noStoreJson(405, { error: { code: 'METHOD' } });
    if (new URL(request.url).search || Number(request.headers.get('content-length') ?? 0) > MAX_COMMAND_BODY_BYTES) {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const text = await request.text();
    if (utf8ByteLength(text) > MAX_COMMAND_BODY_BYTES) return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
    const command = JSON.parse(text) as TDevContentCommand;
    const valid = Boolean(command)
      && !Object.keys(command).some((key) => key !== 'action' && key !== 'input')
      && DEV_CONTENT_ACTIONS.has(command.action)
      && Boolean(command.input)
      && typeof command.input === 'object';
    if (!valid) throw new DevContentFailure(400, 'INVALID_REQUEST');
    const reply = await devProjectOf(env).command(principal, command);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: translate command parsing or actor errors into wire JSON
    return devContentFailure(error);
  }
}

/** The callback binding is fresh for one invocation. Neither the cookie nor an identity header crosses it. */
export function devContentExecution(
  ...[principal, env, ctx, origin]: [principal: IDevContentPrincipal | null, env: IDevContentEnv, ctx: IHostContext | undefined, origin: string]
): TRequestExecution {
  return async (request, target) => {
    if (!principal) return { request, callerOutbound: null };
    const entrypoint = ctx?.exports?.DevCallerOutbound as ((options: { props: IDevContentCallbackProps }) => { fetch(request: Request): Promise<Response> }) | undefined;
    // Local code is admitted by its actual private provider and integrity, not a module namespace.
    const privateBase = new URL('private/', env.DEFAULT_PROVIDER_ORIGIN).href;
    const allowed = await devProjectOf(env).authorize(principal)
      && target.source?.store === 'provider-private'
      && Boolean(target.sourceUrl?.startsWith(privateBase))
      && Boolean(target.source.integrity)
      && typeof entrypoint === 'function';
    if (!allowed) return { request, callerOutbound: null };
    return { request, callerOutbound: entrypoint({ props: { origin, principal: { ...principal } } }) };
  };
}

function isAllowedCallbackTarget(url: URL, method: string): boolean {
  if (CALLBACK_POST_PATHS.has(url.pathname) && method === 'POST') return true;
  if (url.pathname.startsWith('/api/server-action/') && CALLBACK_ACTION_METHODS.has(method)) return true;
  return CALLBACK_GET_PATHS.has(url.pathname) && method === 'GET';
}

export function devContentCallbackRequest(request: Request, props: IDevContentCallbackProps): Request {
  const url = new URL(request.url);
  const validPrincipal = Boolean(props?.principal)
    && isHex64(props.principal.root)
    && isHex64(props.principal.session)
    && Number.isSafeInteger(props.principal.expiresAtMs)
    && props.principal.expiresAtMs > Date.now();
  const validOrigin = url.origin === props.origin && !request.headers.has('authorization') && !request.headers.has('cookie');
  if (!validPrincipal || !validOrigin || !isAllowedCallbackTarget(url, request.method)) {
    throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
  }
  const headers = new Headers(request.headers);
  for (const name of STRIPPED_CALLBACK_HEADERS) headers.delete(name);
  return new Request(request, { headers, redirect: 'manual' });
}

export function verifyDevContentPrincipal(env: IDevContentEnv, principal: IDevContentPrincipal): Promise<boolean> {
  return devProjectOf(env).authorize(principal);
}

export async function devManagedRead(request: Request, env: IDevContentEnv, key: string): Promise<Response> {
  const value = await devProjectOf(env).readManaged(key, request.headers.get('if-none-match'));
  return new Response(value.body, {
    status: value.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(value.etag ? { etag: value.etag } : {}),
      ...(value.target ? { 'x-mosetta-resource-target': JSON.stringify(value.target) } : {}),
    },
  });
}

export function devPublicPublished(env: IDevContentEnv): Promise<string[]> {
  return devProjectOf(env).publicPublished();
}

export function devManagedList(env: IDevContentEnv, prefix: string): Promise<IDevManagedListItem[]> {
  return devProjectOf(env).listManaged(prefix);
}

export function handleDevContentInfo(
  ...[request, env, principal, path]: [request: Request, env: IDevContentEnv, principal: IDevContentPrincipal | null, path: string]
): Response | null {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || (path !== '/__mosetta__/project' && path !== '/__mosetta__/scopes')) {
    return null;
  }
  if (request.method !== 'GET') return noStoreJson(405, { error: { code: 'METHOD' } });
  if (path.endsWith('/scopes')) {
    return noStoreJson(200, {
      revision: 0,
      create: false,
      scopes: [{ id: 'common', title: 'Common', description: 'The local project scope.', revision: 0, manage: false }],
    });
  }
  const url = new URL(request.url);
  return noStoreJson(200, {
    host: url.host,
    publicOrigin: url.origin,
    workbench: '/workbench',
    pages: [],
    signedIn: principal ? { id: 'local-developer', via: 'local', login: 'Developer' } : null,
    editor: principal !== null,
    may: principal ? [{ projectId: 'dev', permission: '*', scopeId: 'common' }] : [],
    authOrigin: null,
    disabledDistributions: [],
    capabilities: { scopes: '/__mosetta__/scopes' },
    icon: null,
  });
}

/** Typed local action reads preserve the original server-issued principal inside the same actor. */
export async function devManagedReadFor(
  ...[env, principal, key, etag, expected]: [env: IDevContentEnv, principal: IDevContentPrincipal, key: string, etag: string | null, expected?: IContentMutationTarget]
): Promise<Response> {
  const value = await devProjectOf(env).readManaged(key, etag, principal, expected);
  return new Response(value.body, {
    status: value.status,
    headers: {
      ...(value.etag ? { etag: value.etag } : {}),
      ...(value.target ? { 'x-mosetta-resource-target': JSON.stringify(value.target) } : {}),
    },
  });
}

export async function devManagedListFor(
  env: IDevContentEnv,
  principal: IDevContentPrincipal,
  prefix: string,
): Promise<IDevManagedStoreListItem[]> {
  const items = await devProjectOf(env).listManaged(prefix, principal);
  return items.map((one) => ({ key: one.Key, size: one.Size, etag: one.ETag, target: one.Target }));
}

/** The dev server selects a real WRITE principal; HTTP identity metadata never selects one. */
export async function handleDevSiteIcon(
  ...[request, env, principal, path]: [request: Request, env: IDevContentEnv, principal: IDevContentPrincipal | null, path: string]
): Promise<Response | null> {
  if (path !== SITE_ICON_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.search) throw new DevContentFailure(400, 'INVALID_REQUEST');
    if (request.headers.has('cookie') && request.headers.get('origin') !== url.origin) {
      throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const bytes = await readBoundedStream(request.body, MAX_ICON_BODY_BYTES, () => new DevContentFailure(413, 'TOO_LARGE'));
    let input: unknown;
    try {
      input = JSON.parse(decodeUtf8(bytes)) as unknown;
    } catch {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const ask = siteIconAskOf(input);
    if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
    const reply = await devProjectOf(env).icon(principal, ask);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: translate site-icon validation or actor errors into wire JSON
    return devContentFailure(error);
  }
}

export function devPreviewTarget(
  ...[env, principal, kind, name]: [env: IDevContentEnv, principal: IDevContentPrincipal, kind: TContentKind, name: string]
): Promise<IContentMutationTarget | null> {
  return devProjectOf(env).previewTarget(principal, kind, name);
}
