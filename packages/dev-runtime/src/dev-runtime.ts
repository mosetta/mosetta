import net from 'node:net';
import type { IWorkerLoader } from '@mosetta/server/types';
import { startNodeDevServer } from './devServer';
import type { IDevServerHandle, IDevServerOptions } from './devServer';
import { NodeWorkerLoader } from './isolateLoader';
import type { INodeWorkerLoaderOptions } from './isolateLoader';
import type { IIntersectionLimits } from './limits';

export {
  DEFAULT_INTERSECTION_LIMITS,
  DISALLOWED_BARE_NODE_BUILTINS,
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
export { renderIsolateWorkerSource } from './isolateWorkerSource';
export { NodeProjectDatabase, openNodeSqlStorage, splitSqlStatements } from './nodeSqlStorage';
export type { ISqlCursor, ISqlStorage } from './nodeSqlStorage';
export { createDiskFetcher } from './diskFetcher';
export type { IFetcher } from './diskFetcher';
export { createDevSecrets, createDevSecretsFactory, devSecretOf, devSecretsThrough } from './devSecrets';
export { startNodeDevServer, serveDev } from './devServer';
export type { IDevServerHandle, IDevServerOptions } from './devServer';

export interface IStartDevServerOptions extends Omit<IDevServerOptions, 'loader'> {
  readonly loader?: IWorkerLoader;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly loaderOptions?: Omit<INodeWorkerLoaderOptions, 'limits'>;
}

/** Checks whether a TCP port on `host` is currently accepting connections. */
export function probePort(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (busy: boolean) => {
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

/**
 * Starts the pure-JS Node dev server with a `NodeWorkerLoader` enforcing strict
 * Cloudflare Workers ∩ VPS intersection limits. Disposing the returned handle
 * closes the HTTP server, SQLite handles, SSE streams, and all worker threads.
 */
export async function startDevServer(options: IStartDevServerOptions): Promise<IDevServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const expectedOrigins = new Set<string>(options.limits?.allowedFetchOrigins ?? []);
  if (options.port > 0) {
    expectedOrigins.add(`http://${host}:${options.port}`);
    if (host === '127.0.0.1') expectedOrigins.add(`http://localhost:${options.port}`);
  }
  if (options.providerOrigin) {
    try {
      expectedOrigins.add(new URL(options.providerOrigin).origin);
    } catch {
      // Ignore malformed providerOrigin.
    }
  }

  const ownsLoader = !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    ...options.loaderOptions,
    limits: {
      ...options.limits,
      allowedFetchOrigins: [...expectedOrigins],
    },
    onLimitViolation: (error, isolateName) => {
      options.loaderOptions?.onLimitViolation?.(error, isolateName);
      options.log?.(`[limit:${error.code}] (${isolateName}) ${error.message}`);
    },
  });

  try {
    const handle = await startNodeDevServer({
      ...options,
      loader,
    });
    return {
      port: handle.port,
      origin: handle.origin,
      async close() {
        await handle.close();
        if (ownsLoader && loader instanceof NodeWorkerLoader) {
          await loader.dispose();
        }
      },
    };
  } catch (error) {
    if (ownsLoader && loader instanceof NodeWorkerLoader) {
      await loader.dispose();
    }
    throw error;
  }
}
