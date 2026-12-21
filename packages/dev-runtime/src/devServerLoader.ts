import { createMosettaLoader, resolveEngine } from '@mosetta/node-host';
import type { TIsolateEngine } from '@mosetta/node-host';
import { NodeWorkerLoader } from './isolateLoader';
import type { INodeWorkerLoaderOptions } from './isolateLoader';
import type { IWorkerLoader } from '@mosetta/server/types';
import { IntersectionLimitError } from './errors';
import type { IIntersectionLimits, TIntersectionLimitCode } from './errors';
import { resolveIntersectionLimits } from './limits';

export interface IManagedDevLoader extends IWorkerLoader {
  ready?(): Promise<void>;
  dispose(): Promise<void>;
}

type TLimitKind = 'cpu' | 'memory' | 'timeout' | 'subrequests';
export interface IDevLoaderSettings {
  readonly cpuMs: number;
  readonly memoryMb: number;
  readonly timeoutMs: number;
  readonly maxSubrequests: number;
  readonly maxWarm?: number;
  readonly onLimit: (kind: TLimitKind, name: string) => void;
}

// HTTP development includes cold renderer startup. Use the same VPS budget on both engines.
export function resolveServerLimits(overrides: Partial<IIntersectionLimits>): IIntersectionLimits {
  return resolveIntersectionLimits(overrides, 750);
}

/** Translate the native pool's resource events into the existing dev log and SSE overlay contract. */
export function devLoaderSettings(
  overrides: Partial<IIntersectionLimits>,
  maxWarm: number | undefined,
  report: (error: IntersectionLimitError, name: string) => void,
): IDevLoaderSettings {
  const { maxCpuMs, maxMemoryMb, maxWallMs, maxSubrequests } = resolveServerLimits(overrides);
  const diagnostics: Record<TLimitKind, [TIntersectionLimitCode, string]> = {
    cpu: ['CPU_LIMIT_EXCEEDED', `Worker exceeded its CPU budget (${maxCpuMs} ms per request)`],
    memory: ['MEMORY_LIMIT_EXCEEDED', `Worker exceeded its ${maxMemoryMb} MiB memory limit`],
    timeout: ['WALL_TIMEOUT', `Worker exceeded its ${maxWallMs} ms deadline`],
    subrequests: ['SUBREQUEST_LIMIT_EXCEEDED', `Worker exceeded ${maxSubrequests} outbound requests`],
  };
  return {
    cpuMs: maxCpuMs,
    memoryMb: maxMemoryMb,
    timeoutMs: maxWallMs,
    maxSubrequests,
    maxWarm,
    onLimit(kind, name) {
      report(new IntersectionLimitError(...diagnostics[kind], { maxCpuMs, maxMemoryMb, maxWallMs, maxSubrequests }), name);
    },
  };
}

export interface IDevLoaderOptions extends INodeWorkerLoaderOptions {
  readonly engine?: TIsolateEngine;
  readonly createLoader?: (settings: IDevLoaderSettings) => IManagedDevLoader;
}

/** Direct callers own the returned loader. Programmatic hosts default to trusted Node execution. */
export function createDevLoader(options: IDevLoaderOptions = {}): IManagedDevLoader {
  const factory = options.createLoader ?? (resolveEngine(options.engine ?? 'node') === 'workerd'
    ? createMosettaLoader : undefined);
  if (!factory) return new NodeWorkerLoader(options);
  return factory(devLoaderSettings(options.limits ?? {}, options.maxWarmIsolates, options.onLimitViolation ?? (() => {})));
}
