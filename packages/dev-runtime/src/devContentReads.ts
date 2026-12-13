// Managed-local content read adapters and callback execution guards.
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget } from '@mosetta/content';
import { publishedKey } from '@mosetta/content/paths';
import { MEDIA_RESOURCE_PATH } from '@mosetta/content/media';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { EXTERNAL_CODE_PATH } from '@mosetta/host-platform/dev-palettes';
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
import { DEV_CONTENT_PROFILE } from './devContentProject';
import { DEV_MEMBERS_PATH, DEV_SCOPES_PATH } from './devContentScopes';
import type {
  DevContentProject,
  IDevContentCallbackProps,
  IDevContentEnv,
  IDevContentPrincipal,
  IManagedListEntry,
} from './devContentProject';
import { detectVirtualWorkbench } from './devVirtualWorkbench';
import { DevContentFailure } from './errors';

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

export function requireDevContentProject(env: IDevContentEnv): DevContentProject {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
  }
  return env.DEV_CONTENT_PROJECT;
}

/** The callback binding is fresh for one invocation. Neither the cookie nor an identity header crosses it. */
export function devContentExecution(
  ...[principal, env, ctx, origin]: [
    principal: IDevContentPrincipal | null,
    env: IDevContentEnv,
    ctx: IHostContext | undefined,
    origin: string,
  ]
): TRequestExecution {
  return async (request, target) => {
    if (!principal) return { request, callerOutbound: null };
    const entrypoint = ctx?.exports?.DevCallerOutbound as
      | ((options: { props: IDevContentCallbackProps }) => { fetch(request: Request): Promise<Response> })
      | undefined;
    const privateBase = new URL('private/', env.DEFAULT_PROVIDER_ORIGIN).href;
    if (
      !(await requireDevContentProject(env).authorize(principal))
      || !target.source
      || target.source.store !== 'provider-private'
      || !target.sourceUrl?.startsWith(privateBase)
      || !target.source.integrity
      || typeof entrypoint !== 'function'
    ) {
      return { request, callerOutbound: null };
    }
    return { request, callerOutbound: entrypoint({ props: { origin, principal: { ...principal } } }) };
  };
}

function isAllowedCallbackRoute(pathname: string, method: string): boolean {
  if ([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH].includes(pathname) && method === 'POST') return true;
  if (pathname.startsWith('/api/server-action/') && ['GET', 'POST', 'HEAD'].includes(method)) return true;
  if (pathname.startsWith(EXTERNAL_CODE_PATH) || pathname.startsWith(MEDIA_RESOURCE_PATH)) return method === 'GET' || method === 'HEAD';
  return ['/__mosetta__/project', DEV_SCOPES_PATH, DEV_MEMBERS_PATH, '/__mosetta__/preview/open', '/__mosetta__/distributions/capabilities'].includes(pathname) && method === 'GET';
}

function callbackRouteAllowed(url: URL, method: string, actionPrefix: string | undefined): boolean {
  if (!actionPrefix) return isAllowedCallbackRoute(url.pathname, method);
  return method === 'POST' && url.pathname.startsWith(actionPrefix);
}

export function devContentCallbackRequest(request: Request, props: IDevContentCallbackProps): Request {
  const url = new URL(request.url);
  const validPrincipal = Boolean(props?.principal)
    && /^[a-f0-9]{64}$/.test(props.principal.root)
    && /^[a-f0-9]{64}$/.test(props.principal.session)
    && Number.isSafeInteger(props.principal.expiresAtMs)
    && props.principal.expiresAtMs > Date.now();
  if (
    !validPrincipal
    || url.origin !== props.origin
    || request.headers.has('authorization')
    || request.headers.has('cookie')
    || !callbackRouteAllowed(url, request.method, props.actionPrefix)
  ) {
    throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
  }
  const headers = new Headers(request.headers);
  for (const name of STRIPPED_CALLBACK_HEADERS) headers.delete(name);
  const init: RequestInit & { duplex?: 'half' } = { headers, redirect: 'manual' };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') init.duplex = 'half';
  return new Request(request, init);
}

export function verifyDevContentPrincipal(env: IDevContentEnv, principal: IDevContentPrincipal): Promise<boolean> {
  return requireDevContentProject(env).authorize(principal);
}

export async function devManagedRead(request: Request, env: IDevContentEnv, key: string): Promise<Response> {
  const value = await requireDevContentProject(env).readManaged(key, request.headers.get('if-none-match'));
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

export async function devPublicPublished(env: IDevContentEnv): Promise<string[]> {
  const keys = await requireDevContentProject(env).publicPublished();
  const vw = await detectVirtualWorkbench(env);
  if (!vw) return keys;
  const virtualKey = publishedKey({ pattern: vw.pattern, name: 'workbench', rev: 1 });
  return keys.includes(virtualKey) ? keys : [...keys, virtualKey].sort();
}

export function devManagedList(env: IDevContentEnv, prefix: string): Promise<IManagedListEntry[]> {
  return requireDevContentProject(env).listManaged(prefix);
}

/** Typed local action reads preserve the original server-issued principal inside the same manager. */
export async function devManagedReadFor(
  ...[env, principal, key, etag, expected]: [
    env: IDevContentEnv,
    principal: IDevContentPrincipal,
    key: string,
    etag: string | null,
    expected?: IContentMutationTarget,
  ]
): Promise<Response> {
  const value = await requireDevContentProject(env).readManaged(key, etag, principal, expected);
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
): Promise<{ readonly key: string; readonly size: number; readonly etag: string; readonly target: IContentMutationTarget }[]> {
  return (await requireDevContentProject(env).listManaged(prefix, principal)).map((one) => ({
    key: one.Key,
    size: one.Size,
    etag: one.ETag,
    target: one.Target,
  }));
}

export function devPreviewTarget(
  ...[env, principal, kind, name]: [
    env: IDevContentEnv,
    principal: IDevContentPrincipal,
    kind: TContentKind,
    name: string,
  ]
): Promise<IContentMutationTarget | null> {
  return requireDevContentProject(env).previewTarget(principal, kind, name);
}
