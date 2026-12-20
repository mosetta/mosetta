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

/** Translate the native pool's resource events into the existing dev log and SSE overlay contract. */
export function devLoaderSettings(
  overrides: Partial<IIntersectionLimits>,
  maxWarm: number | undefined,
  report: (error: IntersectionLimitError, name: string) => void,
): IDevLoaderSettings {
  // Match the native VPS request budget. A cold dispatch also loads the renderer module graph.
  const { maxCpuMs, maxMemoryMb, maxWallMs, maxSubrequests } = resolveIntersectionLimits(overrides, 750);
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
