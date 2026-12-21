import { createMosettaLoader, createPublicFetch, resolveEngine } from '@mosetta/node-host';
import type { TIsolateEngine } from '@mosetta/node-host';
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
import { devLoaderSettings, resolveServerLimits } from './devServerLoader';
import type { IDevLoaderSettings, IManagedDevLoader } from './devServerLoader';
import type { IIntersectionLimits, IntersectionLimitError } from './errors';
import { NodeWorkerLoader } from './isolateLoader';
import type { INodeWorkerLoaderOptions } from './isolateLoader';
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
export type { IDevLoaderSettings, IManagedDevLoader } from './devServerLoader';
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

export interface ICreateDevRuntimeOptions extends Omit<IDevRuntimeOptions, 'loader'> {
  readonly loader?: IWorkerLoader;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly loaderOptions?: Omit<INodeWorkerLoaderOptions, 'limits'>;
}

export interface IStartDevServerOptions extends Omit<IDevServerOptions, 'loader'> {
  readonly loader?: IWorkerLoader;
  /** Omit for the programmatic Node default. An injected loader takes precedence. */
  readonly engine?: TIsolateEngine;
  /** The server owns a loader returned by this factory. A supplied loader remains caller-owned. */
  readonly createLoader?: (settings: IDevLoaderSettings) => IManagedDevLoader;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly loaderOptions?: Omit<INodeWorkerLoaderOptions, 'limits'>;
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

async function disposeOwnedLoader(ownsLoader: boolean, loader: IWorkerLoader): Promise<void> {
  if (ownsLoader && loader instanceof NodeWorkerLoader) {
    await loader.dispose();
  }
}

/**
 * Creates a completely portless pure-JS Node dev runtime (`Request -> Response`, zero bound TCP
 * ports) with a `NodeWorkerLoader` enforcing strict Cloudflare Workers ∩ VPS intersection limits.
 */
export async function createDevRuntime(options: ICreateDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  const origin = new URL(options.origin ?? DEFAULT_DEV_RUNTIME_ORIGIN).origin;
  const effectiveLimits = buildEffectiveLimits(options.limits, [origin, options.providerOrigin]);
  const handleLimitViolation = createLimitViolationHandler({
    buildStore: options.buildStore,
    loaderOnLimitViolation: options.loaderOptions?.onLimitViolation,
    onLimitViolation: options.onLimitViolation,
    log: options.log,
  });

  const ownsLoader = !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    ...options.loaderOptions,
    limits: effectiveLimits,
    onLimitViolation: handleLimitViolation,
  });

  try {
    const runtime = await createNodeDevRuntime({
      ...options,
      origin,
      loader,
      limits: effectiveLimits,
      onLimitViolation: handleLimitViolation,
    });
    return {
      origin: runtime.origin,
      fetch: (input, init) => runtime.fetch(input, init),
      async close(): Promise<void> {
        await runtime.close();
        await disposeOwnedLoader(ownsLoader, loader);
      },
    };
  } catch (error) {
    await disposeOwnedLoader(ownsLoader, loader);
    throw error;
  }
}

/**
 * Creates a pure in-RAM, portless Node dev runtime (`Request -> Response`, zero disk I/O, zero
 * bound TCP ports) with a `NodeWorkerLoader` enforcing strict Cloudflare Workers ∩ VPS limits.
 */
export async function createMemoryDevRuntime(
  options: IMemoryDevRuntimeOptions = {},
): Promise<IMemoryDevRuntimeHandle> {
  const origin = new URL(options.origin ?? DEFAULT_DEV_RUNTIME_ORIGIN).origin;
  const buildStore = options.buildStore ?? createMemoryBuildStore(options.files);
  const effectiveLimits = buildEffectiveLimits(options.limits, [origin, options.providerOrigin]);
  const handleLimitViolation = createLimitViolationHandler({
    buildStore,
    loaderOnLimitViolation: options.loaderOptions?.onLimitViolation,
    onLimitViolation: options.onLimitViolation,
    log: options.log,
  });

  const ownsLoader = !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    ...options.loaderOptions,
    maxWarmIsolates: options.maxWarmIsolates ?? options.loaderOptions?.maxWarmIsolates,
    limits: effectiveLimits,
    onLimitViolation: handleLimitViolation,
  });

  try {
    const runtime = await createNodeMemoryDevRuntime({
      ...options,
      buildStore,
      origin,
      loader,
      limits: effectiveLimits,
      onLimitViolation: handleLimitViolation,
    });
    return {
      origin: runtime.origin,
      buildStore: runtime.buildStore,
      get files(): ReadonlyMap<string, Uint8Array> {
        return runtime.files;
      },
      content: runtime.content,
      fetch: (input, init) => runtime.fetch(input, init),
      async close(): Promise<void> {
        await runtime.close();
        await disposeOwnedLoader(ownsLoader, loader);
      },
    };
  } catch (error) {
    await disposeOwnedLoader(ownsLoader, loader);
    throw error;
  }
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

function createServerLoader(
  options: IStartDevServerOptions,
  effectiveLimits: Partial<IIntersectionLimits>,
  handleLimitViolation: ReturnType<typeof createLimitViolationHandler>,
) {
  const engine = options.createLoader ? undefined : resolveEngine(options.engine ?? 'node');
  const createLoader = options.createLoader ?? (engine === 'workerd' ? createMosettaLoader : undefined);
  const loader: IManagedDevLoader = createLoader
    ? createLoader(devLoaderSettings(effectiveLimits, options.loaderOptions?.maxWarmIsolates, handleLimitViolation))
    : new NodeWorkerLoader({ ...options.loaderOptions, limits: effectiveLimits, onLimitViolation: handleLimitViolation });
  const publicFetch = options.publicFetch ?? (options.engine && engine ? createPublicFetch() : undefined);
  return { loader, publicFetch };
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
  const { loader, publicFetch } = createServerLoader(options, effectiveLimits, handleLimitViolation);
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
