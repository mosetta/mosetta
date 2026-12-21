import type { IIsolateLimits, IIsolatePoolOptions, IIsolateSnapshot } from './pool.mjs';

export { capability, type ICapability, type TCapabilityMethods } from './pool.mjs';

/** @deprecated Use explicit capabilities or bindingMethods instead. */
export type TBindingType = 'Store' | 'Database' | 'Secrets' | 'Outbound' | 'Telemetry';
export interface ILoaderOptions extends IIsolatePoolOptions {
  /** Stop admitting new work after this many invocations. Replace the process once idle. */
  readonly maxRequestsPerProcess?: number;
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
    IIsolateLimits & { readonly fresh?: boolean; readonly group?: string };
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
export declare class WorkerdLoader {
  constructor(options?: ILoaderOptions);
  ready(): Promise<void>;
  setPublicFetch(transport: (request: Request) => Promise<Response>): void;
  get(key: string, factory: () => IWorkerSource<unknown> | Promise<IWorkerSource<unknown>>): IWorkerHandle;
  load(source: IWorkerSource<unknown>): IWorkerHandle;
  forget(key: string): void;
  readonly activeCapabilityCount: number;
  readonly warmIsolateCount: number;
  warmIsolateKeys(): string[];
  snapshot(): IIsolateSnapshot;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
