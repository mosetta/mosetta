import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import {
  HostRunnerCache,
  PlatformRunnerPool,
  handleHostCallerOutbound,
  platformAddressListOf,
  platformInternalSecretOf,
  platformPreviewKeyOf,
  servePlatformRequest,
} from '@mosetta/host-platform/wiring';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
} from '@mosetta/services';
import { SqlRegistry } from '@mosetta/tenancy';
import { createNativeInvokeFetcher, createNativeSqlDatabase } from '../sqlAdapter';
import { NativePlatformAuthorities } from './nativeAuthorities';
import { buildNativeBaseExports, serveNativeCabinet } from './nativeCabinetAndServices';
import {
  createNativeHostContext,
  createNativeLoopbackFetch,
  handleNativeCapabilityRequest,
} from './nativeHostContext';
import type { INativeHostExportsOptions } from './nativeHostContext';
import { NativeWorkerLoader } from './nativeLoader';
import {
  NATIVE_CLIENT_IP_HEADER,
  buildNativePlatformExports,
  createNativeServePlatform,
} from './nativePlatformWiring';
import type { TServePlatformFn } from './nativePlatformWiring';
import { resolveNativeProviders } from './nativeProviders';
import {
  createIdentityConsumerEnv,
  createNativeDatabaseRpc,
  loadNativeRealConfig,
  nativeClientIp,
} from './nativeTypes';
import type { INativeRealConfig, INativeRealEnv } from './nativeTypes';

interface IPlatformRuntimeState {
  readonly cfg: INativeRealConfig;
  readonly permissions: ProjectPermissionCatalogues;
  readonly runnerPool: PlatformRunnerPool;
  readonly cabinetCache: HostRunnerCache;
  cabinetId: { readonly value: string | undefined; readonly at: number } | null;
}

let runtimeState: IPlatformRuntimeState | null = null;

function ensureState(cfg: INativeRealConfig, loopbackFetch: typeof fetch): IPlatformRuntimeState {
  if (runtimeState) return runtimeState;
  runtimeState = {
    cfg,
    permissions: new ProjectPermissionCatalogues(loopbackFetch),
    runnerPool: new PlatformRunnerPool(),
    cabinetCache: new HostRunnerCache(loopbackFetch),
    cabinetId: null,
  };
  return runtimeState;
}

async function resolveCabinetId(state: IPlatformRuntimeState, env: INativeRealEnv): Promise<string | undefined> {
  if (state.cfg.raw.CABINET_PROJECT) return state.cfg.raw.CABINET_PROJECT;
  const now = Date.now();
  if (state.cabinetId && now - state.cabinetId.at < 10_000) return state.cabinetId.value;
  try {
    const registryDb = createNativeSqlDatabase(env.DATABASE.open('registry'));
    const found = await new SqlRegistry(registryDb).bySubdomain('platform');
    const value = found?.status === 'active' && found.ready === true ? found.id : undefined;
    state.cabinetId = { value, at: now };
    return value;
  } catch {
    // fallback: transient registry lookup failure defers cabinet discovery
    return undefined;
  }
}

interface IPreparedPlatform {
  readonly cfg: INativeRealConfig;
  readonly openInternalDb: (id: string) => IDatabaseRpc;
  readonly authorities: NativePlatformAuthorities;
  readonly platformExports: INativeHostExportsOptions;
  readonly servePlatform: TServePlatformFn;
  readonly serveCabinet: (req: Request, contentSource?: IRootSourceAdmission) => Promise<Response>;
  readonly handlePlatformDirect: (req: Request) => Promise<Response>;
}

function createPlatformDirectHandler(opts: {
  readonly authorities: NativePlatformAuthorities;
  readonly loopbackFetch: typeof fetch;
  readonly openInternalDb: (id: string) => IDatabaseRpc;
  readonly getServePlatform: () => TServePlatformFn;
}): (req: Request) => Promise<Response> {
  const { authorities, loopbackFetch, openInternalDb, getServePlatform } = opts;
  return (req: Request): Promise<Response> => {
    const pEnv = authorities.platformEnvOf();
    return servePlatformRequest(req, {
      // Never start the storage sweep without the code and database purge ports.
      cabinetProjectId: pEnv.CABINET_PROJECT,
      templateSubdomain: pEnv.ROOT_PROJECT_TEMPLATE?.templateSubdomain ?? 'template',
      internalSecret: platformInternalSecretOf(pEnv),
      allowedIps: platformAddressListOf(pEnv),
      previewKey: platformPreviewKeyOf(pEnv),
      clientIp: nativeClientIp,
      projectAuthorizationSource: authorities.projectAuthorizationSource,
      previewReadConfig: authorities.previewReadConfigOf,
      contentFetch: () => loopbackFetch,
      internalHttp: authorities.platformInternalHttp,
      internalDatabase: openInternalDb,
      internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],
      serveProject: (innerReq, admitPreview) => getServePlatform()(innerReq, { admitPreview }),
      onError: (error) => IdentityHostAccess.failure(error),
    });
  };
}

function buildPreparedPlatform(opts: {
  readonly state: IPlatformRuntimeState;
  readonly env: INativeRealEnv;
  readonly loopbackFetch: typeof fetch;
  readonly cabinetId: string | undefined;
  readonly waitUntil?: (work: Promise<unknown>) => void;
}): IPreparedPlatform {
  const { state, env, loopbackFetch, cabinetId, waitUntil } = opts;
  const { cfg } = state;
  const providers = resolveNativeProviders(cfg);
  const registryDb = createNativeSqlDatabase(env.DATABASE.open('registry'));
  const openAppDb = (id: string) => createNativeDatabaseRpc(env.DATABASE.open(`app_${id}`));
  const openInternalDb = (id: string) => createNativeDatabaseRpc(env.DATABASE.open(`internal_${id}`));
  const identityConsumerEnv = createIdentityConsumerEnv(cfg, createNativeInvokeFetcher(env.INVOKE, 'sys:auth'));
  let platformCtx!: IHostContext;
  let servePlatform!: TServePlatformFn;
  let serveCabinet!: (req: Request, contentSource?: IRootSourceAdmission) => Promise<Response>;
  let handlePlatformDirect!: (req: Request) => Promise<Response>;

  const platformFetcher = { fetch: (req: Request) => handlePlatformDirect(req) };
  const loader = env.LOADER ? new NativeWorkerLoader(env.LOADER) : undefined;
  const authorities = new NativePlatformAuthorities({
    permissions: state.permissions,
    config: cfg,
    providers,
    registryDb,
    openInternalDatabase: openInternalDb,
    cabinetProjectId: () => cabinetId,
    loader,
    apiFetcher: createNativeInvokeFetcher(env.INVOKE, 'sys:api'),
    identityConsumerEnv,
    fetchImpl: loopbackFetch,
  });

  const baseExports = buildNativeBaseExports({
    loopbackFetch,
    openAppDb,
    authorities,
    cabinetProjectId: () => cabinetId,
    identityConsumerEnv,
  });
  const platformExports = buildNativePlatformExports({
    baseExports,
    cfg,
    authorities,
    openInternalDb,
    identityConsumerEnv,
    getPlatformCtx: () => platformCtx,
    getServePlatform: () => servePlatform,
  });
  platformCtx = createNativeHostContext(platformExports, waitUntil);
  const cabinetCtx = createNativeHostContext({
    ...baseExports,
    callerOutbound: (req, props) => handleHostCallerOutbound(
      req,
      props,
      (forwarded, content) => serveCabinet(forwarded, content),
      { clientIpHeader: NATIVE_CLIENT_IP_HEADER, onError: (error) => IdentityHostAccess.failure(error) },
    ),
  }, waitUntil);

  servePlatform = createNativeServePlatform({
    cfg,
    registryDb,
    openInternalDb,
    runnerPool: state.runnerPool,
    platformCtx,
    authorities,
    identityConsumerEnv,
    loopbackFetch,
  });
  serveCabinet = (req, contentSource) => serveNativeCabinet({
    request: req,
    contentSource,
    cfg,
    providers,
    cabinetId,
    registryDb,
    cabinetCache: state.cabinetCache,
    cabinetCtx,
    platformFetcher,
    identityConsumerEnv,
    authorities,
    loader,
  });
  handlePlatformDirect = createPlatformDirectHandler({
    authorities,
    loopbackFetch,
    openInternalDb,
    getServePlatform: () => servePlatform,
  });
  return { cfg, openInternalDb, authorities, platformExports, servePlatform, serveCabinet, handlePlatformDirect };
}

/**
 * Production `sys:platform` worker bundle for standalone `mosetta-rt serve`.
 * Serves `/__mosetta_rt_cap__/*`, apex/cabinet (`serveDedicatedProject`), and multi-tenant projects.
 */
export async function handleRealPlatformRequest(
  request: Request,
  env: INativeRealEnv,
  ctx?: { waitUntil?(work: Promise<unknown>): void },
): Promise<Response> {
  const cfg = runtimeState?.cfg ?? await loadNativeRealConfig(env.SECRETS);
  const loopbackFetch = createNativeLoopbackFetch(cfg, env.STORE, env.INVOKE);
  const state = ensureState(cfg, loopbackFetch);
  const cabinetId = await resolveCabinetId(state, env);
  const waitUntil = ctx?.waitUntil ? (work: Promise<unknown>) => ctx.waitUntil!(work) : undefined;
  const prepared = buildPreparedPlatform({ state, env, loopbackFetch, cabinetId, waitUntil });

  const url = new URL(request.url);
  if (url.pathname.startsWith('/__mosetta_rt_cap__/')) {
    if (url.origin !== 'https://cap.internal') return new Response('Forbidden', { status: 403 });
    return handleNativeCapabilityRequest(request, prepared.platformExports);
  }
  if (url.pathname.startsWith('/internal/')) {
    return prepared.handlePlatformDirect(request);
  }
  const host = url.hostname.toLowerCase();
  if (host === prepared.cfg.cabinetHost || host === prepared.cfg.platformDomain) {
    return prepared.serveCabinet(request);
  }
  return prepared.handlePlatformDirect(request);
}

export default {
  fetch(request: Request, env: INativeRealEnv, ctx?: { waitUntil?(work: Promise<unknown>): void }): Promise<Response> {
    return handleRealPlatformRequest(request, env, ctx);
  },
};
