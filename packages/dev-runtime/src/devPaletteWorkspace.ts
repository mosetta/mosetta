import path from 'node:path';
import { createLocalPalettePlatform, isLocalPaletteRoute, limitActionGrants, localPaletteAssetBase } from '@mosetta/host-platform/dev-palettes';
import type { ILocalPalettePlatform, ILocalPaletteRequest, TLocalManagedPalettePages } from '@mosetta/host-platform/dev-palettes';
import { parseTileId } from '@mosetta/core/naming';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { TRequestExecution, TRequestStoreGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { ConnectorHandle, connectorsFromSingleOrigin } from '@mosetta/stores';
import { devContentExecution } from './devContent';
import type { IDevContentPrincipal } from './devContent';
import type { IDevContentCallbackProps } from './devContentProject';
import { requireDevContentProject } from './devContentReads';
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

export function paletteRequestOf(env: IDevEnv, state: IDevRuntimeState, origin: string): Promise<ILocalPaletteRequest | undefined> {
  if (!env.DEV_PALETTES) return Promise.resolve(undefined);
  const providers = registryOf(env, state).providers;
  return env.DEV_PALETTES.request(origin, providers.length ? providers : connectorsFromSingleOrigin(env.DEFAULT_PROVIDER_ORIGIN ?? origin), state.localFetch);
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

export function localPaletteExecution(event: ILocalActionEvent): TRequestExecution {
  const fallback = devContentExecution(event.principal, event.env, event.ctx, event.origin);
  if (!event.palette) return fallback;
  const { admit } = event.palette;
  return async (request, target) => {
    const admission = await admit(target);
    if (admission instanceof Response) return admission;
    const { external, evaluation } = admission;
    if (!external) return limitActionGrants(await fallback(request, target), admission);
    return limitActionGrants({
      request,
      ...(event.principal ? { store: event.store } : {}),
      callerOutbound: evaluation.needsOutbound ? externalCallback(target, event) : null,
    }, admission);
  };
}
