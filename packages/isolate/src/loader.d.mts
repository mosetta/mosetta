import type { IIsolateLimits, IIsolatePoolOptions, IIsolateSnapshot, TIsolateEngine } from './pool.mjs';

export { capability, type ICapability, type TCapabilityMethods, type TIsolateEngine } from './pool.mjs';

/** @deprecated Use explicit capabilities or bindingMethods instead. */
export type TBindingType = 'Store' | 'Database' | 'Secrets' | 'Outbound' | 'Telemetry';
export interface ILoaderOptions extends IIsolatePoolOptions {
  /** Trusted worker_threads settings. Native execution ignores these options. */
  readonly node?: {
    readonly allowedNodeBuiltins?: readonly string[];
    readonly enforceProcessEnv?: boolean;
    readonly throwOnLimit?: boolean;
    /** End an open response cleanly when its client disconnects. */
    readonly closeOnAbort?: boolean;
  };
  /** Stop admitting new work after this many invocations. Replace the process once idle. */
  readonly maxRequestsPerProcess?: number;
  /** Workerd only. Bounded wait for a busy site with warmOverlap, 0 (default) to 120 ms. */
  readonly siteWaitMs?: number;
  /** Global outbound requests per invocation. Scoped capabilities are accounted separately. */
  readonly maxSubrequests?: number;
  readonly onLimit?: (kind: 'cpu' | 'memory' | 'timeout' | 'subrequests', key: string) => void;
  /** Drain already submitted notifications on these bindings before returning headers. */
  readonly flushBindings?: readonly string[];
  readonly siteOf?: (key: string) => string;
  /** Trusted adapter policy for existing service objects. Only matching functions are forwarded. */
  readonly bindingMethods?: (key: string) => readonly string[] | null | undefined;
  /** @deprecated Use bindingMethods or capability(). */
  readonly bindingType?: (key: string) => TBindingType | null;
  readonly policy?: (site: string, key: string, request: Request) =>
    IIsolateLimits & { readonly fresh?: boolean; readonly group?: string; readonly warmOverlap?: boolean };
}

export interface IWorkerSource<TOutbound = { fetch(request: Request): Promise<Response> | Response } | null> {
  readonly mainModule: string;
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly modules: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly globalOutbound?: TOutbound;
}
export interface IWorkerHandle {
  getEntrypoint(name?: string, options?: { props?: Record<string, unknown> }): {
    fetch(request: Request): Promise<Response>;
  };
}

/** Host-level loader. A key must identify immutable code, environment and static authority. */
declare class Loader {
  constructor(options?: ILoaderOptions);
  ready(): Promise<void>;
  setPublicFetch(transport: (request: Request) => Promise<Response>): void;
  get(key: string, factory: () => IWorkerSource<unknown> | Promise<IWorkerSource<unknown>>): IWorkerHandle;
  load(source: IWorkerSource<unknown>): IWorkerHandle;
  forget(key: string): void;
  readonly activeCapabilityCount: number;
  readonly warmIsolateCount: number;
  warmIsolateKeys(): string[];
  /** Consume the host decision for one request. No worker identity or project data is returned. */
  takeAdmission(request: Request): string | undefined;
  snapshot(): IIsolateSnapshot;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export declare class WorkerdLoader extends Loader {
  readonly engine: 'workerd';
}

/** In-memory ES modules in worker_threads. Only for code trusted by this Node process. */
export declare class NodeWorkerLoader extends Loader {
  readonly engine: 'node';
}

export declare function resolveEngine(engine?: TIsolateEngine): 'node' | 'workerd';
export declare function createLoader(options?: ILoaderOptions): WorkerdLoader | NodeWorkerLoader;
