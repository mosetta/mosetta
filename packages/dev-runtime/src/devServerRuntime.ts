// Portless pure-JS dev runtime builders (disk-backed and pure in-RAM) sharing one runtime core.
import fs from 'node:fs';
import path from 'node:path';
import type { IWorkerLoader } from '@mosetta/server/types';
import { devContentBacking } from './devArchiveRuntime';
import { DEV_CONTENT_PROFILE, devContentFailure, DevContentProject } from './devContent';
import { openDevPaletteWorkspace } from './devPaletteWorkspace';
import { serveDev } from './devServer';
import { buildDevHostContext, wrapLoaderWithLocalOutbound } from './devServerHostContext';
import { stateFor } from './devServerStorage';
import { DEFAULT_DEV_RUNTIME_ORIGIN } from './devServerTypes';
import type {
  IDevContentProfileConfig,
  IDevEnv,
  IDevRuntimeFetchers,
  IDevRuntimeHandle,
  IDevRuntimeOptions,
  IDevRuntimeState,
  IMemoryDevRuntimeHandle,
  IMemoryDevRuntimeOptions,
} from './devServerTypes';
import { addOriginSafely } from './devUtils';
import { createDiskFetcher } from './diskFetcher';
import { DevServerConfigError } from './errors';
import type { IIntersectionLimits, IntersectionLimitError } from './errors';
import { NodeWorkerLoader } from './isolateLoader';
import { resolveIntersectionLimits } from './limits';
import { createMemoryBuildStore } from './memoryBuildStore';
import type { IMemoryBuildStore } from './memoryBuildStore';
import { createMemoryFetcher, createPrefixedMemoryFetcher, toMemoryFileMap } from './memoryFetcher';
import { NodeProjectDatabase, openNodeSqlStorage } from './nodeSqlStorage';

interface IInternalDevRuntimeOptions {
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly providersJson?: string;
  readonly appRoot?: string;
  readonly contentProfile?: IDevContentProfileConfig | null;
  readonly archiveBindings?: Pick<IDevEnv, 'DEV_ARCHIVE' | 'DEV_ARCHIVE_MEDIA'>;
  readonly loader?: IWorkerLoader;
  readonly ownsLoader?: boolean;
  readonly localOutbound?: boolean;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly databaseDir: string;
  readonly fetchers: IDevRuntimeFetchers;
  readonly buildStore?: IMemoryBuildStore;
  readonly log?: (line: string) => void;
}

function toRuntimeRequest(input: RequestInfo | URL, init: RequestInit | undefined, origin: string): Request {
  if (input instanceof Request) return init ? new Request(input, init) : input;
  const target = typeof input === 'string' ? new URL(input, origin) : input;
  return new Request(target, init);
}

function validateContentProfile(profile: IDevContentProfileConfig | null): void {
  if (!profile) return;
  const valid = /^[a-f0-9]{64}$/.test(profile.root)
    && /^[a-f0-9]{96}$/.test(profile.bootstrap)
    && Number.isSafeInteger(profile.expiresAtMs);
  if (!valid) {
    throw new DevServerConfigError('INVALID_CONTENT_PROFILE', 'invalid managed local content profile');
  }
}

function openContentProject(profile: IDevContentProfileConfig | null, baseEnv: IDevEnv): DevContentProject | null {
  if (!profile) return null;
  let contentDbPath: string;
  if (profile.stateDir === ':memory:') {
    contentDbPath = ':memory:';
  } else {
    fs.mkdirSync(profile.stateDir, { recursive: true, mode: 0o700 });
    contentDbPath = path.join(profile.stateDir, 'content-profile.sqlite');
  }
  return new DevContentProject(openNodeSqlStorage(contentDbPath), baseEnv);
}

function buildBaseDevEnv(
  options: IInternalDevRuntimeOptions,
  providerOrigin: string,
  effectiveLoader: IWorkerLoader,
): IDevEnv {
  const { files, pages, prefabs, media, app, secrets } = options.fetchers;
  const profile = options.contentProfile ?? null;
  return {
    DEFAULT_PROVIDER_ORIGIN: providerOrigin,
    PROVIDERS: options.providersJson,
    LOADER: effectiveLoader,
    FILES: files,
    ...(options.buildStore ? { BUILD_STORE: options.buildStore } : {}),
    PAGES: pages,
    PREFABS: prefabs,
    MEDIA: media,
    APP: app,
    DEV_SECRETS: secrets,
    ...options.archiveBindings,
    ...(options.appRoot ? { DEV_APP_ROOT: options.appRoot } : {}),
    ...(profile
      ? {
        DEV_CONTENT_PROFILE,
        DEV_CONTENT_ROOT: profile.root,
        DEV_CONTENT_BOOTSTRAP: profile.bootstrap,
        DEV_CONTENT_BOOTSTRAP_EXPIRES: String(profile.expiresAtMs),
      }
      : {}),
  };
}

async function closeLocalProjects(resources: {
  readonly content: DevContentProject | null;
  readonly palettes: Awaited<ReturnType<typeof openDevPaletteWorkspace>> | null;
  readonly database: NodeProjectDatabase | null;
}): Promise<void> {
  try {
    await resources.content?.close();
  } finally {
    resources.palettes?.close();
    resources.database?.close();
  }
}

async function createDevRuntimeCore(options: IInternalDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  const origin = new URL(options.origin ?? DEFAULT_DEV_RUNTIME_ORIGIN).origin;
  const providerOrigin = options.providerOrigin ?? `${origin}/`;
  const contentProfile = options.contentProfile ?? null;
  validateContentProfile(contentProfile);

  const ownsLoader = options.ownsLoader ?? !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    limits: { enforceSsrf: false, ...options.limits },
    onLimitViolation: options.onLimitViolation,
  });

  const localOrigins = new Set<string>([origin]);
  addOriginSafely(localOrigins, providerOrigin);

  let stateRef: IDevRuntimeState | null = null;
  const effectiveLoader = options.localOutbound
    ? wrapLoaderWithLocalOutbound(loader, {
      localOrigins,
      resolvedLimits: resolveIntersectionLimits(options.limits),
      getState: () => stateRef,
      onLimitViolation: options.onLimitViolation,
    })
    : loader;

  const shutdownController = new AbortController();
  let projectDatabase: NodeProjectDatabase | null = null;
  let devContentProject: DevContentProject | null = null;
  let devPalettes: Awaited<ReturnType<typeof openDevPaletteWorkspace>> | null = null;

  try {
    projectDatabase = new NodeProjectDatabase(options.databaseDir, { businessOnly: Boolean(contentProfile) });
    devPalettes = contentProfile ? await openDevPaletteWorkspace(contentProfile, options.archiveBindings?.DEV_ARCHIVE?.disabledDistributions) : null;
    const baseEnv = { ...buildBaseDevEnv(options, providerOrigin, effectiveLoader), DEV_PALETTES: devPalettes?.palette };
    devContentProject = openContentProject(contentProfile, baseEnv);
    const env: IDevEnv = { ...baseEnv, DEV_CONTENT_PROJECT: devContentProject ?? undefined };
    const state = stateFor(env, [origin, providerOrigin]);
    stateRef = state;
    state.dispatch = (req) => serveDev(req, env, state.ctx, undefined, state.shutdownSignal).catch(devContentFailure);

    const db = projectDatabase;
    const ctx = buildDevHostContext(env, state, {
      db,
      databaseDir: options.databaseDir,
      secrets: options.fetchers.secrets,
      shutdownSignal: shutdownController.signal,
    });
    state.ctx = ctx;
    state.shutdownSignal = shutdownController.signal;

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        shutdownController.abort();
        await closeLocalProjects({ content: devContentProject, palettes: devPalettes, database: db });
        if (ownsLoader && loader instanceof NodeWorkerLoader) await loader.dispose();
      })();
      return closePromise;
    };

    return {
      origin,
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const webReq = toRuntimeRequest(input, init, origin);
        return serveDev(webReq, env, ctx, undefined, shutdownController.signal).catch(devContentFailure);
      },
      close,
    };
  } catch (error) {
    shutdownController.abort();
    await closeLocalProjects({ content: devContentProject, palettes: devPalettes, database: projectDatabase });
    if (ownsLoader && loader instanceof NodeWorkerLoader) await loader.dispose();
    throw error;
  }
}

export async function createNodeDevRuntimeWithOutbound(
  options: IDevRuntimeOptions,
  localOutbound: boolean,
): Promise<IDevRuntimeHandle> {
  if (!options.buildStore && !options.staticDir) {
    throw new DevServerConfigError('MISSING_STATIC_SOURCE', 'createNodeDevRuntime requires either buildStore or staticDir');
  }
  const { contentBase, app, ...backing } = await devContentBacking(options);
  const filesFetcher = options.buildStore
    ? options.buildStore.fetcher
    : createDiskFetcher(options.staticDir!, { writable: false });

  return createDevRuntimeCore({
    ...backing,
    origin: options.origin,
    providerOrigin: options.providerOrigin,
    providersJson: options.providersJson,
    appRoot: options.appRoot,
    loader: options.loader,
    localOutbound,
    limits: options.limits,
    onLimitViolation: options.onLimitViolation,
    buildStore: options.buildStore,
    log: options.log,
    fetchers: {
      files: filesFetcher,
      pages: createDiskFetcher(path.join(contentBase, 'pages'), { writable: true }),
      prefabs: createDiskFetcher(path.join(contentBase, 'prefabs'), { writable: true }),
      media: createDiskFetcher(path.join(contentBase, 'media'), { writable: true }),
      app,
      secrets: createDiskFetcher(path.join(options.appRoot, '.mosetta'), { writable: false }),
    },
  });
}

/**
 * Creates a completely portless pure-JS Node dev runtime (`Request -> Response`, zero bound TCP ports).
 */
export function createNodeDevRuntime(options: IDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  return createNodeDevRuntimeWithOutbound(options, true);
}

/**
 * Creates a pure in-RAM, portless Node dev runtime (`Request -> Response`, zero disk I/O, zero bound TCP ports).
 */
export async function createMemoryDevRuntime(
  options: IMemoryDevRuntimeOptions = {},
): Promise<IMemoryDevRuntimeHandle> {
  const buildStore = options.buildStore ?? createMemoryBuildStore(options.files);
  const content = toMemoryFileMap(options.content);
  const contentProfile: IDevContentProfileConfig | null = options.contentProfile
    ? { ...options.contentProfile, stateDir: options.contentProfile.stateDir ?? ':memory:' }
    : null;

  const ownsLoader = !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    ...options.loaderOptions,
    maxWarmIsolates: options.maxWarmIsolates ?? options.loaderOptions?.maxWarmIsolates,
    limits: { enforceSsrf: false, ...options.limits },
    onLimitViolation: options.onLimitViolation ?? options.loaderOptions?.onLimitViolation,
  });

  const handle = await createDevRuntimeCore({
    origin: options.origin,
    providerOrigin: options.providerOrigin,
    providersJson: options.providersJson,
    appRoot: options.appRoot,
    contentProfile,
    loader,
    ownsLoader,
    localOutbound: true,
    limits: options.limits,
    onLimitViolation: options.onLimitViolation ?? options.loaderOptions?.onLimitViolation,
    databaseDir: ':memory:',
    buildStore,
    log: options.log,
    fetchers: {
      files: buildStore.fetcher,
      pages: createPrefixedMemoryFetcher(content, 'pages', { writable: true }),
      prefabs: createPrefixedMemoryFetcher(content, 'prefabs', { writable: true }),
      media: createPrefixedMemoryFetcher(content, 'media', { writable: true }),
      app: createMemoryFetcher(content, { writable: false }),
      secrets: createPrefixedMemoryFetcher(content, '.mosetta', { writable: false }),
    },
  });

  return {
    origin: handle.origin,
    buildStore,
    get files(): ReadonlyMap<string, Uint8Array> {
      return buildStore.files;
    },
    content,
    fetch: (input, init) => handle.fetch(input, init),
    close: () => handle.close(),
  };
}
