// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
import { WorkerEntrypoint } from 'cloudflare:workers';
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import { PREVIEW_OPEN_PATH } from '@mosetta/content/preview';
import { databaseThrough } from '@mosetta/server/database';
import { devPathOf, handleContent } from '@mosetta/server/devContent';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { grantThrough, useCapabilityFetch } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  devContentCallbackRequest,
  devContentContext,
  devContentExecution,
  handleDevContentBootstrap,
  handleDevContentCommands,
  handleDevContentInfo,
  handleDevSiteIcon,
  verifyDevContentPrincipal,
} from './devContentRoutes';
import type { IDevContentCallbackProps, IDevContentPrincipal } from './devContentTypes';
import { DEV_MEMORY_REVOKE_PATH, handleDevProjectMemory } from './devProjectMemoryRoute';
import { devSecretsThrough } from './devSecrets';
import { devPreviewReadsThrough, devStoreReadsThrough } from './devStoreReads';
import {
  authorize,
  CORS_HEADERS,
  rawContentWrite,
  registryOf,
  verifiedDevWrite,
} from './devWorkerAuth';
import type { IDevEnv } from './devWorkerAuth';
import {
  handleAuxiliaryRoutes,
  handleDevFilesOverlay,
  handleStaticAndContent,
  sanitizeRenderRequest,
} from './devWorkerRoutes';
import { keyFor, serveObject, serveS3 } from './devWorkerStorage';
import { devContentFailure } from './errors';

/** the one project a dev host serves — its database's name in `.mosetta/database/` */
const DEV_PROJECT = 'dev';

const PROTECTED_PATHS = new Set([
  PROJECT_MEMORY_PATH,
  DEV_MEMORY_REVOKE_PATH,
  '/__mosetta__/site/icon',
  '/__mosetta__/content/commands',
  '/__mosetta__/project',
]);

let worker: FactoryGate | null = null;
// env of the CURRENT request: the runner outlives requests, but the fetcher bindings do not
let activeEnv: IDevEnv | null = null;

/**
 * Fetch for the runner that avoids our own socket: our origin is served straight from disk.
 * Going over loopback for every artifact is an extra hop plus socket-level errors
 * (`connect(): Can't assign requested address`) that we have actually hit.
 */
function localFetch(): typeof fetch {
  const real = fetch.bind(globalThis);
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const env = activeEnv;
    const own = env?.DEFAULT_PROVIDER_ORIGIN ?? '';
    if (!env?.FILES || !own || !request.url.startsWith(own)) return real(request);
    const requestUrl = new URL(request.url);
    const path = devPathOf(requestUrl);
    if (path === null) return new Response('bad request path', { status: 400 });
    if (rawContentWrite(request, path)) return new Response('Use the private typed callback', { status: 403 });
    // S3 form BEFORE keyFor: otherwise `/__mosetta_s3__/…` would match the public zone
    const s3 = await serveS3({ request, url: requestUrl, env, path });
    if (s3) return s3;
    const key = keyFor(path);
    if (key) {
      const hit = await serveObject({ env, key, request });
      if (hit) return hit;
    }
    // not an artifact but a content surface (the app's config.json, revisions) — serve it RIGHT
    // HERE from our own bindings: no socket comes into play at all
    const inside = await handleContent(request, requestUrl, env, path);
    if (inside) return inside;
    console.warn(`[mosetta dev] self-fetch not served locally: ${request.url}`);
    return real(request);
  };
}

async function resolveRequestPrincipal(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly path: string;
  readonly privatePrincipal?: IDevContentPrincipal;
}): Promise<IDevContentPrincipal | null> {
  const { request, url, env, path, privatePrincipal } = options;
  if (privatePrincipal) return privatePrincipal;
  const protectedCall = PROTECTED_PATHS.has(path) || path.startsWith('/api/server-action');
  if (protectedCall) {
    return devContentContext(request, env, await verifiedDevWrite(request, url, env));
  }
  const previewNavigation = request.method === 'GET' && (path === PREVIEW_OPEN_PATH || url.searchParams.has('previewToken'));
  return previewNavigation ? devContentContext(request, env, false) : null;
}

async function handleManagedDevRoutes(options: {
  readonly request: Request;
  readonly env: IDevEnv;
  readonly principal: IDevContentPrincipal | null;
  readonly path: string;
}): Promise<Response | null> {
  const { request, env, principal, path } = options;
  return await handleDevProjectMemory(request, env, principal, path)
    ?? await handleDevSiteIcon(request, env, principal, path)
    ?? await handleDevContentCommands(request, env, principal, path)
    ?? handleDevContentInfo(request, env, principal, path);
}

// Re-exported WorkerEntrypoints and DurableObjects offered via ctx.exports / bindings.
export { StoreCapability } from './storeCapability';
export { DevSecrets } from './devSecrets';
export { DatabaseCapability, ProjectDatabase } from './database';
export { DevProjectDatabase } from './devProjectDatabase';
export { DevStoreRead } from './devStoreReads';
export { DevContentProject } from './devContentProject';

// …and it reaches our own origin the way the runner does: from disk, no loopback socket
useCapabilityFetch(localFetch());

export async function serveDev(
  ...[request, env, ctx, privatePrincipal]: [request: Request, env: IDevEnv, ctx?: IHostContext, privatePrincipal?: IDevContentPrincipal]
): Promise<Response> {
  const url = new URL(request.url);
  const path = devPathOf(url);
  if (path === null) return new Response('bad request path', { status: 400, headers: CORS_HEADERS });
  activeEnv = env;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const bootstrap = await handleDevContentBootstrap(request, env, path);
  if (bootstrap) return bootstrap;
  const principal = await resolveRequestPrincipal({ request, url, env, path, privatePrincipal });
  const managed = await handleManagedDevRoutes({ request, env, principal, path });
  if (managed) return managed;
  if (rawContentWrite(request, path)) return new Response('Use typed content commands', { status: 403, headers: CORS_HEADERS });
  const denied = await authorize({ request, url, env, path });
  if (denied) return denied;

  const overlay = await handleDevFilesOverlay(env, url, path);
  if (overlay) return overlay;
  const s3 = await serveS3({ request, url, env, path });
  if (s3) return s3;
  const aux = await handleAuxiliaryRoutes({ request, url, env, principal, path });
  if (aux) return aux;
  const staticOrContent = await handleStaticAndContent({ request, url, env, path });
  if (staticOrContent) return staticOrContent;

  const sanitized = sanitizeRenderRequest(request, principal);
  if (!worker) {
    worker = env.FILES
      ? new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', localFetch(), registryOf(env).providers)
      : FactoryGate.fromEnv(env);
  }
  return worker.fetch(
    sanitized,
    env,
    grantThrough(ctx, devStoreReadsThrough(ctx, principal), await devPreviewReadsThrough(request, env, ctx, principal)),
    undefined,
    devSecretsThrough(ctx),
    undefined,
    undefined,
    databaseThrough(ctx, DEV_PROJECT),
    devContentExecution(principal, env, ctx, url.origin),
  );
}

export default {
  fetch: (request: Request, env: IDevEnv, ctx?: IHostContext): Promise<Response> => serveDev(request, env, ctx).catch(devContentFailure),
};

/** A fresh, private invocation callback. No identity header, cookie or globalOutbound confers it. */
export class DevCallerOutbound extends WorkerEntrypoint<IDevEnv, IDevContentCallbackProps> {
  async fetch(request: Request): Promise<Response> {
    try {
      const forwarded = devContentCallbackRequest(request, this.ctx.props);
      if (!await verifyDevContentPrincipal(this.env, this.ctx.props.principal)) {
        return new Response('Local principal expired', { status: 403 });
      }
      return serveDev(forwarded, this.env, this.ctx as unknown as IHostContext, this.ctx.props.principal);
    } catch (error) {
      // fallback: translate callback validation or dispatch errors into wire JSON
      return devContentFailure(error);
    }
  }
}
