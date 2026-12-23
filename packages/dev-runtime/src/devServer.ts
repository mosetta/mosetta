// Node owns the single-port dev server. The selected IWorkerLoader executes application code.
import { disabledAtPath } from '@mosetta/host-platform/dev-palettes';
import { databaseThrough } from '@mosetta/server/database';
import { devPathOf } from '@mosetta/server/devContent';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  devContentFailure,
  handleDevContentBootstrap,
} from './devContent';
import type { IDevContentPrincipal } from './devContent';
import { devScopesOf } from './devContentScopes';
import { localPaletteReply, localPaletteExecution, paletteRequestOf } from './devPaletteWorkspace';
import { handleDevSandboxRoute } from './devSandbox';
import { devSecretsThrough } from './devSecrets';
import { registryOf } from './devServerAuth';
import { startNodeDevServer } from './devServerHttp';
import {
  handleDevFilesEndpoints,
  handleProtectedDevRoutes,
  handleStaticAndContentRoutes,
  needsWorkbenchLoginGuide,
  resolveDevPrincipal,
  sanitizeForwardRequest,
} from './devServerPipeline';
import { createRequestTelemetry } from './devServerRequestTrace';
import { createMemoryDevRuntime, createNodeDevRuntime } from './devServerRuntime';
import { stateFor } from './devServerStorage';
import { handleDevTelemetry } from './devServerTelemetry';
import { renderWorkbenchLoginGuideHtml } from './devServerTiles';
import {
  CORS,
  DEFAULT_DEV_RUNTIME_ORIGIN,
  DEV_PROJECT,
  PING_PATH,
} from './devServerTypes';
import type {
  IDevContentProfileConfig,
  IDevEnv,
  IDevRuntimeHandle,
  IDevRuntimeOptions,
  IDevRuntimeState,
  IDevServerHandle,
  IDevServerOptions,
  IMemoryDevRuntimeHandle,
  IMemoryDevRuntimeOptions,
} from './devServerTypes';
import { devPreviewReadsThrough, devStoreReadsThrough } from './devStoreReads';

export { createMemoryDevRuntime, createNodeDevRuntime, DEFAULT_DEV_RUNTIME_ORIGIN, startNodeDevServer };
export type {
  IDevContentProfileConfig,
  IDevEnv,
  IDevRuntimeHandle,
  IDevRuntimeOptions,
  IDevServerHandle,
  IDevServerOptions,
  IMemoryDevRuntimeHandle,
  IMemoryDevRuntimeOptions,
};

async function dispatchToFactoryGate(
  request: Request,
  url: URL,
  options: {
    readonly env: IDevEnv;
    readonly state: IDevRuntimeState;
    readonly ctx?: IHostContext;
    readonly principal: IDevContentPrincipal | null;
    readonly reqPath: string;
  },
): Promise<Response> {
  const { env, state, ctx, principal, reqPath } = options;
  const palette = await paletteRequestOf(env, state, url.origin);
  const scopes = devScopesOf(env).map(({ id }) => id);
  const { disabled, renderDisabled, disabledExtensions } = palette ?? {};
  const sanitized = sanitizeForwardRequest(request, principal, disabledAtPath(reqPath, disabled, renderDisabled), scopes, disabledExtensions);
  const paletteKey = palette?.paletteKey ? `${url.origin}|${palette.paletteKey}` : undefined;
  if (!state.worker || state.paletteKey !== paletteKey) {
    state.paletteKey = paletteKey;
    state.worker = env.FILES
      ? new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', palette?.catalogFetch ?? state.localFetch,
        palette?.providers ?? registryOf(env, state).providers, null, paletteKey ? `dev:${paletteKey}` : '')
      : FactoryGate.fromEnv(env);
  }
  const telemetry = await createRequestTelemetry(sanitized, url, { state, reqPath });
  const store = grantThrough(ctx, devStoreReadsThrough(ctx, principal), await devPreviewReadsThrough(sanitized, env, ctx, principal));
  const event = { principal, env, ctx, origin: url.origin, palette, store };
  const response = await state.worker.fetch(
    sanitized,
    env,
    store,
    undefined,
    devSecretsThrough(ctx),
    undefined,
    undefined,
    databaseThrough(ctx, DEV_PROJECT),
    localPaletteExecution(event),
    telemetry.factoryTelemetry,
  );
  telemetry.finish(response.status);
  return localPaletteReply(sanitized, response, event);
}

async function dispatchAfterStatic(
  request: Request,
  url: URL,
  options: {
    readonly env: IDevEnv;
    readonly state: IDevRuntimeState;
    readonly ctx?: IHostContext;
    readonly principal: IDevContentPrincipal | null;
    readonly reqPath: string;
  },
): Promise<Response> {
  const { env, state, ctx, principal, reqPath } = options;
  const sandboxRes = await handleDevSandboxRoute(request, url, {
    env,
    state,
    reqPath,
    renderLive: (stageRequest, stageUrl) => dispatchToFactoryGate(stageRequest, stageUrl, {
      env,
      state,
      ctx,
      principal: null,
      reqPath: stageUrl.pathname,
    }),
  });
  if (sandboxRes) return sandboxRes;
  if (await needsWorkbenchLoginGuide(request, url, { env, reqPath })) return renderWorkbenchLoginGuideHtml();
  return dispatchToFactoryGate(request, url, { env, state, ctx, principal, reqPath });
}

export async function serveDev(
  ...[request, env, ctx, privatePrincipal, shutdownSignal]: [
    request: Request,
    env: IDevEnv,
    ctx?: IHostContext,
    privatePrincipal?: IDevContentPrincipal,
    shutdownSignal?: AbortSignal,
  ]
): Promise<Response> {
  const url = new URL(request.url);
  const reqPath = devPathOf(url);
  if (reqPath === null) return new Response('bad request path', { status: 400, headers: CORS });
  if (request.method === 'OPTIONS' || reqPath === PING_PATH) return new Response(null, { status: 204, headers: CORS });

  const state = stateFor(env);
  if (ctx && !state.ctx) state.ctx = ctx;
  if (shutdownSignal && !state.shutdownSignal) state.shutdownSignal = shutdownSignal;
  if (!state.dispatch) {
    state.dispatch = (req) => serveDev(req, env, state.ctx, undefined, state.shutdownSignal).catch(devContentFailure);
  }

  const early = await handleDevContentBootstrap(request, env, reqPath)
    ?? await handleDevTelemetry(request, url, { state, reqPath });
  if (early) return early;

  const principal = await resolveDevPrincipal(request, url, { env, state, reqPath, privatePrincipal });
  const handled = await handleProtectedDevRoutes(request, url, { env, state, reqPath, principal })
    ?? await handleDevFilesEndpoints(request, url, { env, reqPath, shutdownSignal })
    ?? await handleStaticAndContentRoutes(request, url, { env, reqPath, principal });
  if (handled) return handled;

  return dispatchAfterStatic(request, url, { env, state, ctx, principal, reqPath });
}
