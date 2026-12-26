import path from 'node:path';
import { approvedMcpListing, evaluateCapabilities, isPaletteMcpQuery, collectorBinding, COLLECTOR, fetchPaletteService, lazyPaletteDatabaseGrant, paletteDatabaseId, wrapReadOnlyDatabaseRpc } from '@mosetta/host-platform/dev-palettes';
import { databaseThrough } from '@mosetta/server/database';
import { createLocalPalettePlatform, isLocalPaletteRoute, limitActionGrants, localPaletteAssetBase } from '@mosetta/host-platform/dev-palettes';
import type { ILocalPalettePlatform, ILocalPaletteRequest, TLocalManagedPalettePages } from '@mosetta/host-platform/dev-palettes';
import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { parseTileId } from '@mosetta/core/naming';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { IRequestExecution, TRequestExecution, TRequestStoreGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { ConnectorHandle, connectorsFromSingleOrigin } from '@mosetta/stores';
import { devContentExecution } from './devContent';
import type { IDevContentPrincipal } from './devContent';
import type { IDevContentCallbackProps } from './devContentProject';
import { requireDevContentProject } from './devContentReads';
import { DEV_PROJECT } from './devServerTypes';
import { devScopesOf, devSiteAllowances, LOCAL_DEVELOPER } from './devContentScopes';
import { registryOf } from './devServerAuth';
import type { IDevContentProfileConfig, IDevEnv, IDevRuntimeState } from './devServerTypes';
import { createDiskFetcher } from './diskFetcher';
import type { IFetcher } from './diskFetcher';
import { createMemoryFetcher } from './memoryFetcher';
import { NodeProjectDatabase } from './nodeSqlStorage';

const MIRROR_ENDPOINT = 'http://dev-palette-objects.invalid/';

function localPaletteMirror(files: IFetcher): ConnectorHandle {
  return new ConnectorHandle({
    name: 'local-palette-mirror', store: 'content', intent: 'read-write',
    connector: { transport: 's3', endpoint: MIRROR_ENDPOINT, bucket: 'palette-mirror' },
  }, async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'PUT' && request.headers.get('if-none-match') === '*') {
      const current = await files.fetch(new Request(request.url, { method: 'HEAD' }));
      if (current.ok) return new Response(null, { status: 412 });
      if (current.status !== 404) return new Response(null, { status: current.status });
    }
    return files.fetch(request);
  });
}

export async function openDevPaletteWorkspace(profile: IDevContentProfileConfig, disabled?: readonly string[]): Promise<{
  readonly palette: ILocalPalettePlatform;
  close(): void;
}> {
  const database = new NodeProjectDatabase(profile.stateDir, { fileName: 'palette-registry.sqlite' });
  const files = profile.stateDir === ':memory:' ? createMemoryFetcher(new Map(), { writable: true })
    : createDiskFetcher(path.join(profile.stateDir, 'palette-objects'), { writable: true });
  try {
    const palette = await createLocalPalettePlatform(database, localPaletteMirror(files), disabled);
    return { palette, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

async function localPackageNamesOf(env: IDevEnv): Promise<Set<string>> {
  const names = new Set<string>();
  if (!env.FILES) return names;
  try {
    const res = await env.FILES.fetch(`http://files/current/public/${STORE_INDEX_KEY}`);
    if (!res.ok) {
      await res.body?.cancel();
      return names;
    }
    const parsed = parseStoreIndex(await res.json());
    for (const pkg of Object.keys(parsed?.palettes ?? {})) names.add(pkg);
  } catch {
    // safe: unavailable local index falls back to empty override set
  }
  return names;
}

export async function paletteRequestOf(env: IDevEnv, state: IDevRuntimeState, origin: string): Promise<ILocalPaletteRequest | undefined> {
  const providers = registryOf(env, state).providers;
  const baseProviders = providers.length ? providers : connectorsFromSingleOrigin(env.DEFAULT_PROVIDER_ORIGIN ?? origin);
  const localPackages = env.DEV_TWIN ? await localPackageNamesOf(env) : new Set<string>();
  const twinProviders = env.DEV_TWIN ? env.DEV_TWIN.providers(origin, localPackages) : [];
  const mergedBase = twinProviders.length ? [...baseProviders, ...twinProviders] : baseProviders;
  const fetchWithTwin = env.DEV_TWIN ? env.DEV_TWIN.catalogFetch(state.localFetch, origin) : state.localFetch;
  if (!env.DEV_PALETTES) {
    if (!env.DEV_TWIN) return undefined;
    return {
      providers: mergedBase,
      catalogFetch: fetchWithTwin,
      paletteKey: env.DEV_TWIN.paletteKey(),
      disabled: env.DEV_TWIN.synced.snapshot.disabledDistributions,
      disabledExtensions: [],
      mcpOverrides: [],
      retiredPaletteVersions: [],
      renderDisabled: [],
      admit: async (target) => ({
        evaluation: await evaluateCapabilities(target, undefined),
        external: false,
        controlled: false,
      }),
      nativePolicy: () => Promise.resolve({ serverAllowed: true, needsConsent: false }),
      serve: () => Promise.resolve(null),
    };
  }
  const view = await env.DEV_PALETTES.request(origin, mergedBase, fetchWithTwin);
  if (!env.DEV_TWIN) return view;
  const twinKey = env.DEV_TWIN.paletteKey();
  return {
    ...view,
    paletteKey: twinKey ? `${view.paletteKey}|twin:${twinKey}` : view.paletteKey,
  };
}

function managedPalettePages(env: IDevEnv, principal: IDevContentPrincipal, origin: string): TLocalManagedPalettePages {
  const project = requireDevContentProject(env);
  return {
    reviewPages: (release) => project.reviewPalettePages(principal, release),
    installPages: async (release, selection, host) => {
      await project.installPalettePages(principal, release, selection, {
        assetBase: localPaletteAssetBase(host, origin), allowServerActions: host.allowServerActions,
      });
    },
    upgradePages: async (release, host, upgrade) => {
      await project.applyPalettePages(principal, release, {
        assetBase: localPaletteAssetBase({ ...host, pin: upgrade.pin }, origin), allowServerActions: host.allowServerActions,
      });
      // The local content profile and palette registry have separate transactions. The request lock
      // holds across the managed page write and the registry comparison made by the common handler.
      return false;
    },
  };
}

export async function handleLocalPaletteRoute(request: Request, env: IDevEnv, event: {
  readonly state: IDevRuntimeState;
  readonly principal: IDevContentPrincipal | null;
}): Promise<Response | null> {
  const { pathname, origin } = new URL(request.url);
  if (!env.DEV_PALETTES || !isLocalPaletteRoute(pathname)) return null;
  const run = async () => {
    const view = await paletteRequestOf(env, event.state, origin);
    return await view?.serve(request, Boolean(event.principal), event.principal ? managedPalettePages(env, event.principal, origin) : undefined) ?? null;
  };
  return request.method === 'GET' || request.method === 'HEAD' ? run() : env.DEV_PALETTES.serialize(run);
}

function externalCallback(target: Parameters<TRequestExecution>[1], event: ILocalActionEvent) {
  const parsed = parseTileId(target.moduleId);
  const principal = event.principal;
  const enter = event.ctx?.exports?.DevCallerOutbound as ((options: { props: IDevContentCallbackProps }) => { fetch(request: Request): Promise<Response> }) | undefined;
  return parsed && principal && typeof enter === 'function' ? enter({ props: {
    origin: event.origin, principal, actionPrefix: serverActionRoute(`${parsed.pkg}@${parsed.version}`, ''),
  } }) : null;
}

interface ILocalActionEvent {
  readonly env: IDevEnv;
  readonly palette?: ILocalPaletteRequest;
  readonly ctx?: IHostContext;
  readonly principal: IDevContentPrincipal | null;
  readonly origin: string;
  readonly store?: TRequestStoreGrant;
}

function localService() {
  const { TELEMETRY_INGEST_URL, TELEMETRY_INGEST_SECRET } = process.env;
  return collectorBinding({ TELEMETRY_INGEST_URL, TELEMETRY_INGEST_SECRET });
}

export function localPaletteReply(request: Request, response: Response, event: ILocalActionEvent): Promise<Response> | Response {
  if (!isPaletteMcpQuery(request, new URL(request.url))) return response;
  const { env, principal, palette } = event;
  if (!principal || !palette) return approvedMcpListing(null, null, response);
  return approvedMcpListing({
    projectId: DEV_PROJECT,
    people: new Map([[LOCAL_DEVELOPER.id, devSiteAllowances(env)]]),
    scopeIds: devScopesOf(env).map(({ id }) => id),
    providers: palette.providers,
    actionCapabilityAdmission: palette.admit,
    disabledDistributions: palette.disabled,
    disabledExtensions: palette.disabledExtensions,
    paletteService: localService(),
  }, LOCAL_DEVELOPER.id, response);
}

function refused(): Response {
  return Response.json({ error: { code: 'PALETTE_NOT_CONNECTED' } }, { status: 403 });
}

async function installedServiceExecution(
  execution: IRequestExecution | Response,
  event: ILocalActionEvent,
): Promise<IRequestExecution | Response> {
  // Native admission has already checked the private source, integrity and the session.
  if (execution instanceof Response) return execution;
  const { principal, env, ctx, origin } = event;
  if (!principal || !execution.callerOutbound) return refused();
  const binding = { projectId: DEV_PROJECT, palette: COLLECTOR.palette };
  const database = databaseThrough(ctx, await paletteDatabaseId(binding)) ?? null;
  const service = localService();
  const callerOutbound = service ? {
    async fetch(request: Request) {
      if (new URL(request.url).origin !== origin || !await requireDevContentProject(env).authorize(principal)) return refused();
      return fetchPaletteService(request, binding, service);
    },
  } : null;
  return { request: execution.request, database, callerOutbound, secrets: null, store: () => null, stripBlock: true };
}

async function resolveLocalPaletteDatabase(
  target: Parameters<TRequestExecution>[1],
  databaseMode: 'none' | 'read' | 'write',
  options: { readonly env: IDevEnv; readonly ctx: IHostContext | undefined },
): Promise<IRequestExecution['database']> {
  if (databaseMode === 'none') return null;
  const pkg = parseTileId(target.moduleId)?.pkg;
  if (!pkg) return undefined;
  const twin = options.env.DEV_TWIN;
  if (twin?.shouldUseRemoteDatabase(pkg)) {
    return () => {
      const remote = twin.remoteDatabaseFor(pkg);
      return databaseMode === 'read' ? wrapReadOnlyDatabaseRpc(remote) : remote;
    };
  }
  return lazyPaletteDatabaseGrant({
    projectId: DEV_PROJECT,
    palette: pkg,
    databaseGrant: (dbId, c) => databaseThrough(c, dbId),
    ctx: options.ctx,
    readOnly: databaseMode === 'read',
  });
}

async function resolveNonExternalExecution(
  request: Request,
  target: Parameters<TRequestExecution>[1],
  options: {
    readonly fallback: TRequestExecution;
    readonly event: ILocalActionEvent;
    readonly admission: Awaited<ReturnType<ILocalPaletteRequest['admit']>>;
  },
): Promise<IRequestExecution | Response> {
  const { fallback, event, admission } = options;
  if (admission instanceof Response) return admission;
  const resolved = await fallback(request, target);
  if (resolved instanceof Response) return resolved;
  const shouldResolveDb = target.capabilities !== undefined || Boolean(event.env.DEV_TWIN);
  const database = shouldResolveDb
    ? await resolveLocalPaletteDatabase(target, admission.evaluation.databaseMode, { env: event.env, ctx: event.ctx })
    : resolved.database;
  return limitActionGrants({ ...resolved, ...(shouldResolveDb ? { database } : {}) }, admission);
}

export function localPaletteExecution(event: ILocalActionEvent): TRequestExecution {
  const fallback = devContentExecution(event.principal, event.env, event.ctx, event.origin);
  return async (request, target) => {
    const installed = parseTileId(target.moduleId)?.pkg === COLLECTOR.palette;
    if (!event.palette) return installed ? refused() : fallback(request, target);
    const admission = await event.palette.admit(target);
    if (admission instanceof Response) return admission;
    const { external, evaluation } = admission;
    if (installed) {
      if (external || !admission.controlled || !evaluation.needsOutbound) return refused();
      return limitActionGrants(await installedServiceExecution(await fallback(request, target), event), admission);
    }
    if (!external) return resolveNonExternalExecution(request, target, { fallback, event, admission });
    return limitActionGrants({
      request,
      ...(event.principal ? { store: event.store } : {}),
      callerOutbound: evaluation.needsOutbound ? externalCallback(target, event) : null,
    }, admission);
  };
}
