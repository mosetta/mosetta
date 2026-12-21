/** Per-module resource settings. CPU time does not include waiting for I/O. */
export interface IIsolateLimits {
  /** Per invocation, shared by every operation in a batch. */
  readonly cpuMs?: number;
  /** CPU budget for module initialization. */
  readonly startupCpuMs?: number;
  /** V8 isolate memory setting, not a hard limit on process RSS. */
  readonly memoryMb?: number;
  /** Wall-clock deadline, including receiving the response body. */
  readonly timeoutMs?: number;
}

export type TIsolateEngine = 'workerd' | 'node' | 'auto';

export interface IIsolatePoolOptions extends IIsolateLimits {
  /** Defaults to workerd. Only use node or auto with trusted local code. */
  readonly engine?: TIsolateEngine;
  /** Override the packaged executable. Supply both binary and sha256 together. */
  readonly binary?: string;
  /** Expected SHA-256 digest of the explicitly selected workerd, encoded as hex. */
  readonly sha256?: string;
  readonly processes?: number;
  readonly maxWarm?: number;
  readonly maxActive?: number;
  readonly perSite?: number;
  readonly cooldownMs?: number;
  readonly threshold?: number;
  readonly debug?: boolean;
}

declare const hostCapability: unique symbol;

/** Host-issued reference. The loader grants a new, revocable handle for each invocation. */
export interface ICapability {
  readonly [hostCapability]: true;
}

export type TCapabilityMethods = Readonly<Record<string, (...args: never[]) => unknown>> & {
  fetch?: (request: Request) => Response | Promise<Response>;
};

/** Expose only the own methods in this record. The original implementation stays in Node. */
export declare function capability(methods: TCapabilityMethods): ICapability;

export interface IIsolateOptions {
  /** A self-contained JavaScript ES module. */
  readonly source: string;
  /** A label for diagnostics. Repeated names do not share module state. */
  readonly name?: string;
  /** Available in ctx.props.bindings for HTTP and this.bindings for ordinary named functions. */
  readonly capabilities?: Readonly<Record<string, ICapability | TCapabilityMethods>>;
  readonly limits?: IIsolateLimits;
  /** Create a new guest instance for every fetch, call or entire batch. */
  readonly fresh?: boolean;
}

export interface IIsolateSnapshot {
  readonly starts: number;
  readonly rotations: number;
  readonly rejected: number;
  readonly cpu: number;
  readonly memory: number;
  readonly timeout: number;
  readonly crashes: number;
  readonly active: number;
  readonly grants: number;
  readonly warm: number;
  readonly workers: readonly {
    readonly pid?: number;
    readonly active: number;
    readonly keys: number;
    readonly cpuMs: number;
    readonly startupCpuMs: number;
    readonly memoryMb: number;
  }[];
}

/** Values supported by the tagged RPC transport. Numbers must be finite. */
export type TIsolateValue =
  | undefined | null | boolean | number | string | bigint | Uint8Array | ArrayBuffer
  | readonly TIsolateValue[]
  | { readonly [name: string]: TIsolateValue };

export type TIsolateCall = readonly [name: string, ...args: TIsolateValue[]];

export interface IIsolate {
  /** Invoke a named function export. The type parameter is a caller assertion, not runtime validation. */
  call<T = TIsolateValue>(name: string, ...args: TIsolateValue[]): Promise<T>;
  /** Execute at most 1024 calls sequentially, stopping on error without undoing earlier calls. */
  batch<T = TIsolateValue>(calls: readonly TIsolateCall[]): Promise<T[]>;
  /** Forward to a named fetch or default.fetch. Read or cancel the response body to release its slot. */
  fetch(request: Request): Promise<Response>;
  /** Stop accepting calls, abort active responses, and release the cached module reference. */
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * @example
 * ```ts
 * import { IsolatePool, type IIsolatePoolOptions } from '@mosetta/isolate';
 * async function demo(config: IIsolatePoolOptions): Promise<number[]> {
 *   await using pool = new IsolatePool(config);
 *   await using worker = await pool.create({
 *     source: 'export function calculate(a, b) { return a + b }',
 *     limits: { cpuMs: 100 },
 *   });
 *   const sum = await worker.call<number>('calculate', 1, 2);
 *   return worker.batch<number>([['calculate', sum, 3], ['calculate', 4, 5]]);
 * }
 * ```
 */
export declare class IsolatePool {
  constructor(options?: IIsolatePoolOptions);
  readonly engine: Exclude<TIsolateEngine, 'auto'>;
  /** Verify the selected runtime. Optional before create. */
  ready(): Promise<void>;
  /** Validate and evaluate the module before resolving the handle. */
  create(options: IIsolateOptions): Promise<IIsolate>;
  snapshot(): IIsolateSnapshot;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
