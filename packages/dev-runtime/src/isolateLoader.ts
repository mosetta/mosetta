import { createMosettaLoader } from '@mosetta/node-host';
import type { IWorkerCode, IWorkerLoader, IWorkerStub } from '@mosetta/server/types';
import { DevIsolateError, IntersectionLimitError } from './errors';
import type { IIntersectionLimits, TIntersectionLimitCode } from './errors';
import { isBlockedInternalUrl, isIntersectionLimitCode, resolveIntersectionLimits } from './limits';

export interface INodeWorkerLoaderOptions {
  readonly limits?: Partial<IIntersectionLimits>;
  readonly maxWarmIsolates?: number;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
}

/** Preserve dev diagnostics and local network policy around the shared Node engine. */
export class NodeWorkerLoader implements IWorkerLoader {
  private readonly loader: ReturnType<typeof createMosettaLoader>;

  private readonly report?: INodeWorkerLoaderOptions['onLimitViolation'];

  constructor(options: INodeWorkerLoaderOptions = {}) {
    const limits = resolveIntersectionLimits(options.limits);
    this.report = options.onLimitViolation;
    this.loader = createMosettaLoader({
      engine: 'node',
      processes: 1,
      maxWarm: Math.max(1, options.maxWarmIsolates ?? 32),
      cpuMs: limits.maxCpuMs,
      memoryMb: limits.maxMemoryMb,
      timeoutMs: limits.maxWallMs,
      maxSubrequests: limits.maxSubrequests,
      node: {
        allowedNodeBuiltins: limits.allowedNodeBuiltins,
        enforceProcessEnv: limits.enforceProcessEnv,
        throwOnLimit: true,
        closeOnAbort: true,
      },
    });
    const allowed = new Set(limits.allowedFetchOrigins);
    this.loader.setPublicFetch(async (request) => {
      if (limits.enforceSsrf && isBlockedInternalUrl(request.url, allowed)) {
        throw new IntersectionLimitError('BLOCKED_INTERNAL_FETCH', `Blocked internal network fetch: ${request.url}`, { url: request.url });
      }
      return fetch(request);
    });
  }

  get warmIsolateCount(): number {
    return this.loader.warmIsolateCount;
  }

  warmIsolateKeys(): string[] {
    return this.loader.warmIsolateKeys();
  }

  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub {
    return this.withDiagnostics(name, this.loader.get(name, factory));
  }

  load(code: IWorkerCode): IWorkerStub {
    return this.withDiagnostics('once', this.loader.load(code));
  }

  dispose(): Promise<void> {
    return this.loader.dispose();
  }

  private withDiagnostics(name: string, stub: IWorkerStub): IWorkerStub {
    return {
      getEntrypoint: (entry, options) => ({
        fetch: async (request) => {
          try {
            const response = await stub.getEntrypoint(entry, options).fetch(request);
            if (response.status >= 400) console.error('debug502', response.status, await response.clone().text());
            return response;
          } catch (error) {
            console.error('debug502', error);
            if (request.signal.aborted) throw request.signal.reason;
            if (!(error instanceof Error)) throw error;
            const { code, details } = error as Error & { code?: string; details?: Readonly<Record<string, unknown>> };
            if (isIntersectionLimitCode(code)) {
              const limit = new IntersectionLimitError(code, error.message, details);
              this.report?.(limit, name);
              throw limit;
            }
            throw new DevIsolateError(error.message === 'Loader disposed' ? 'ISOLATE_DISPOSED' : 'ISOLATE_WORKER_ERROR',
              error.message, { name: error.name, parentError: error });
          }
        },
      }),
    };
  }
}

export type { IIntersectionLimits, TIntersectionLimitCode };
