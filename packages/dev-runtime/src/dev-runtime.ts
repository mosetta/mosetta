import { createPublicFetch } from '@mosetta/node-host';
import net from 'node:net';
import type { IWorkerLoader } from '@mosetta/server/types';
import {
  createMemoryDevRuntime as createNodeMemoryDevRuntime,
  createNodeDevRuntime,
  DEFAULT_DEV_RUNTIME_ORIGIN,
  startNodeDevServer,
} from './devServer';
import type {
  IDevRuntimeHandle,
  IDevRuntimeOptions,
  IDevServerHandle,
  IDevServerOptions,
  IMemoryDevRuntimeHandle,
  IMemoryDevRuntimeOptions,
} from './devServer';
import { addOriginSafely } from './devUtils';
import { createDevLoader, resolveServerLimits } from './devServerLoader';
import type { IIntersectionLimits, IntersectionLimitError } from './errors';
import { formatLimitDiagnostic } from './limits';
import { createMemoryBuildStore } from './memoryBuildStore';
import type { IMemoryBuildStore } from './memoryBuildStore';

export {
  DevContentFailure,
  DevIsolateError,
  DevProjectMemoryFailure,
  DevRuntimeError,
  DevSecretsError,
  DevServerConfigError,
  DevSqlError,
} from './errors';
export type {
  IDevIsolateErrorOptions,
  IDevRuntimeErrorOptions,
  TDevIsolateErrorCode,
  TDevSecretsErrorCode,
  TDevServerConfigErrorCode,
  TDevSqlErrorCode,
} from './errors';
export {
  DEFAULT_INTERSECTION_LIMITS,
  DISALLOWED_BARE_NODE_BUILTINS,
  formatLimitDiagnostic,
  IntersectionLimitError,
  isAllowedBuiltinImport,
  isBlockedInternalUrl,
  isDisallowedExternalImport,
  isIntersectionLimitCode,
  parseLimitErrorMessage,
  resolveIntersectionLimits,
} from './limits';
export type { IIntersectionLimits, TIntersectionLimitCode } from './limits';
export { NodeWorkerLoader } from './isolateLoader';
export type { INodeWorkerLoaderOptions } from './isolateLoader';
export { createDevLoader } from './devServerLoader';
export type { IDevLoaderOptions, IDevLoaderSettings, IManagedDevLoader } from './devServerLoader';
export { openLocalDevProfile } from './devProfile';
export { resolveEngine as resolveDevEngine } from '@mosetta/node-host';
export { NodeProjectDatabase, openNodeSqlStorage, splitSqlStatements } from './nodeSqlStorage';
export { NodeProjectDatabaseRegistry } from './nodeProjectDatabaseRegistry';
export type { ISqlCursor, ISqlStorage } from './nodeSqlStorage';
export { acquireDevProfileWriter } from './devProfileWriter';
export { importDevSiteArchive } from './devArchiveImport';
export { createDiskFetcher } from './diskFetcher';
export type { IFetcher } from './diskFetcher';
export { createMemoryBuildStore } from './memoryBuildStore';
export type {
  IDevBuildStatus,
  IMemoryBuildStore,
  IPublishResult,
  TDevBuildStoreEvent,
  TDevBuildStoreListener,
} from './memoryBuildStore';
export { createMemoryFetcher, createPrefixedMemoryFetcher, toMemoryFileMap } from './memoryFetcher';
export type { IMemoryFetcherOptions, TMemoryFileInit, TMemoryFileValue } from './memoryFetcher';
export { createDevSecrets, createDevSecretsFactory, devSecretOf, devSecretsThrough } from './devSecrets';
export { resolveDevSandboxMode } from './devSandbox';
export type { IResolveDevSandboxOptions } from './devSandbox';
export { buildSandboxCatalog } from './sandbox/sandboxCatalog';
export type { ISandboxCatalog, ISandboxEntityEntry, ISandboxTileEntry } from './sandbox/sandboxCatalog';
export { DevTwinError } from './twin/twinErrors';
export type { TDevTwinErrorCode } from './twin/twinErrors';
export { DevTwinCacheStore, defaultTwinCacheDir, sha256DigestOf, sriToSha256Hex } from './twin/twinCache';
export type {
  ICachedFileEntry,
  ICachedMediaBlob,
  ICachedPaletteRelease,
  ICachedSiteMediaRecord,
  ICachedSitePageRecord,
  ICachedSiteTwinSnapshot,
} from './twin/twinCache';
export { assertReadOnlyRemoteRequest, createReadOnlyRemoteFetch, READ_ONLY_MCP_TOOLS } from './twin/twinReadOnlyGuard';
export { syncRemotePaletteToCache } from './twin/twinPaletteSync';
export type { IRemotePaletteSpec, ISyncPaletteResult } from './twin/twinPaletteSync';
export { syncLocalSiteTwin } from './twin/twinSiteSync';
export type { ISyncedLocalSiteTwin, ISyncLocalSiteTwinOptions } from './twin/twinSiteSync';
export { DevTwinRuntime, TWIN_CODE_PREFIX, TWIN_PRIVATE_ORIGIN } from './twin/twinRuntime';
export type { IDevTwinRuntimeOptions } from './twin/twinRuntime';
export { createRemotePaletteDatabase } from './twin/twinRemoteDatabase';
export type { IRemotePaletteDatabaseOptions } from './twin/twinRemoteDatabase';
export {
  diagnoseTwinSecrets,
  formatMissingSecretHints,
  parseDotEnv,
  readDotEnvLocal,
  readLocalConfiguredSecretKeys,
} from './twin/twinSecrets';
export type { IDeclaredSecretRequirement, ISecretDiagnosticsResult } from './twin/twinSecrets';
export { createNodeDevRuntime, DEFAULT_DEV_RUNTIME_ORIGIN, startNodeDevServer, serveDev } from './devServer';
export type {
  IDevContentProfileConfig,
  IDevEnv,
  IDevRuntimeHandle,
  IDevRuntimeOptions,
  IDevServerHandle,
  IDevServerOptions,
  IMemoryDevRuntimeHandle,
  IMemoryDevRuntimeOptions,
} from './devServer';

export type { IDevRuntimeOptions as ICreateDevRuntimeOptions };

export interface IStartDevServerOptions extends Omit<IDevServerOptions, 'loader'> {
  readonly loader?: IWorkerLoader;
}

interface ILimitCallbackConfig {
  readonly buildStore?: IMemoryBuildStore;
  readonly loaderOnLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly log?: (line: string) => void;
}

function createLimitViolationHandler(
  config: ILimitCallbackConfig,
): (error: IntersectionLimitError, isolateName: string) => void {
  return (error: IntersectionLimitError, isolateName: string): void => {
    const diagnostic = formatLimitDiagnostic(error, isolateName);
    config.buildStore?.report('runtime', diagnostic);
    config.loaderOnLimitViolation?.(error, isolateName);
    config.onLimitViolation?.(error, isolateName);
    config.log?.(diagnostic);
  };
}

function buildEffectiveLimits(
  limits: Partial<IIntersectionLimits> | undefined,
  extraOrigins: readonly (string | undefined)[],
): Partial<IIntersectionLimits> {
  const expectedOrigins = new Set<string>(limits?.allowedFetchOrigins ?? []);
  for (const raw of extraOrigins) addOriginSafely(expectedOrigins, raw);
  return { ...limits, allowedFetchOrigins: [...expectedOrigins] };
}

function runtimeSettings(options: IDevRuntimeOptions | IMemoryDevRuntimeOptions) {
  const origin = new URL(options.origin ?? DEFAULT_DEV_RUNTIME_ORIGIN).origin;
  const limits = buildEffectiveLimits(options.limits, [origin, options.providerOrigin]);
  return {
    origin,
    limits: options.engine ? resolveServerLimits(limits) : limits,
    onLimitViolation: createLimitViolationHandler({
      buildStore: options.buildStore,
      loaderOnLimitViolation: options.loaderOptions?.onLimitViolation,
      onLimitViolation: options.onLimitViolation,
      log: options.log,
    }),
  };
}

/** Run the development request pipeline without an HTTP listener. */
export async function createDevRuntime(options: IDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  return createNodeDevRuntime({ ...options, ...runtimeSettings(options) });
}

/** Run the same pipeline with in-memory build files, content and SQLite. */
export async function createMemoryDevRuntime(
  options: IMemoryDevRuntimeOptions = {},
): Promise<IMemoryDevRuntimeHandle> {
  const buildStore = options.buildStore ?? createMemoryBuildStore(options.files);
  return createNodeMemoryDevRuntime({ ...options, buildStore, ...runtimeSettings({ ...options, buildStore }) });
}

/** Checks whether a TCP port on `host` is currently accepting connections. */
export function probePort(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (busy: boolean): void => {
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

/** Starts the Node HTTP host. Explicit engine selection uses the same public network transport on all hosts. */
export async function startDevServer(options: IStartDevServerOptions): Promise<IDevServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const portOrigins = options.port > 0
    ? [`http://${host}:${options.port}`, ...(host === '127.0.0.1' ? [`http://localhost:${options.port}`] : [])]
    : [];
  const limits = buildEffectiveLimits(options.limits, [...portOrigins, options.providerOrigin]);
  const effectiveLimits = options.engine ? resolveServerLimits(limits) : limits;
  const handleLimitViolation = createLimitViolationHandler({
    buildStore: options.buildStore,
    loaderOnLimitViolation: options.loaderOptions?.onLimitViolation,
    onLimitViolation: options.onLimitViolation,
    log: options.log,
  });
  const settings = { ...options, limits: effectiveLimits, onLimitViolation: handleLimitViolation };
  if (options.loader) return startNodeDevServer({ ...settings, loader: options.loader });
  const publicFetch = options.publicFetch ?? (options.engine && !options.createLoader ? createPublicFetch() : undefined);
  const loader = createDevLoader({
    ...options.loaderOptions,
    engine: options.engine,
    createLoader: options.createLoader,
    limits: effectiveLimits,
    onLimitViolation: handleLimitViolation,
  });
  try {
    await loader.ready?.();
    const handle = await startNodeDevServer({ ...settings, loader, publicFetch });
    let closing: Promise<void> | undefined;
    return {
      port: handle.port,
      origin: handle.origin,
      close(): Promise<void> {
        return closing ??= handle.close().finally(() => loader.dispose());
      },
    };
  } catch (error) {
    await loader.dispose();
    throw error;
  }
}
