// Layer 1 VPS isolate loader contract invariants (shared with `edgeRuntimeLoader.ts`):
// - Zero Durable Objects: user isolates run statelessly in an LRU warm pool (`WarmIsolatePool`)
//   with per-request loopback capabilities kept open across SSE streams until `AbortSignal` / close.
// - Repeated `546` supervisor kills trip `IsolateCircuitBreaker` (`503` + `retry-after`) per site
//   so a misbehaving isolate cannot starve the shared host pool.
import { Errors } from '@mosetta/core';
import { VpsRuntimeError } from './errors';

export const VPS_CAPABILITY_PATH = '/__mosetta_vps_cap__';
export const VPS_CAP_TOKEN_HEADER = 'x-mosetta-vps-cap-token';
export const VPS_CAP_META_HEADER = 'x-mosetta-vps-cap-meta';
export const VPS_CAP_BINDING_HEADER = 'x-mosetta-vps-cap-binding';
export const VPS_CAP_OP_HEADER = 'x-mosetta-vps-cap-op';
export const VPS_CAP_KEY_HEADER = 'x-mosetta-vps-cap-key';
export const VPS_CAP_ETAG_HEADER = 'x-mosetta-vps-cap-etag';
export const VPS_CAP_BODY_TYPE_HEADER = 'x-mosetta-vps-cap-body-type';
export const VPS_CAP_PUT_META_HEADER = 'x-mosetta-vps-cap-put-meta';
export const VPS_CAP_FETCH_METHOD_HEADER = 'x-mosetta-vps-cap-method';
export const VPS_CAP_FETCH_URL_HEADER = 'x-mosetta-vps-cap-url';
export const VPS_CAP_FETCH_HEADERS_HEADER = 'x-mosetta-vps-cap-headers';
export const VPS_CAP_ERROR_HEADER = 'x-mosetta-vps-cap-error';

export interface IEdgeRuntimeWorker {
  fetch(request: Request): Promise<Response>;
}

export interface IEdgeRuntimeCreateOptions {
  readonly servicePath: string;
  readonly memoryLimitMb?: number;
  readonly workerTimeoutMs?: number;
  readonly cpuTimeSoftLimitMs?: number;
  readonly cpuTimeHardLimitMs?: number;
  readonly noModuleCache?: boolean;
  readonly allowRemoteModules?: boolean;
  readonly permissions?: {
    readonly allow_net: readonly string[];
    readonly allow_env?: readonly string[];
  };
  readonly importMapPath?: string;
  readonly envVars?: readonly (readonly [string, string])[];
  readonly forceCreate?: boolean;
}

/**
 * Abstract host adapter over `supabase/edge-runtime` (`EdgeRuntime` + `Deno` filesystem APIs).
 * Allows deterministic unit testing of `EdgeRuntimeWorkerLoader` in Node/Vitest without Docker.
 */
export interface IEdgeRuntimeHost {
  createUserWorker(options: IEdgeRuntimeCreateOptions): Promise<IEdgeRuntimeWorker>;
  applySupabaseTag(origReq: Request, innerReq: Request): void;
  mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<void>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  rm(path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>;
}

export interface IEdgeRuntimeLoaderOptions {
  /** Base directory where materialized user worker modules are written (default: `'/var/lib/mosetta/isolates'`). */
  readonly isolatesDir?: string;
  /** Maximum number of warm isolates retained in the LRU cache (default: `64`). */
  readonly maxWarmIsolates?: number;
  /** Private egress port serving `/__mosetta_vps_cap__` (default: `9001`). */
  readonly capHost?: string;
  readonly capPort?: number;
  /** Memory limit in MB passed to `createUserWorker` (default: `128`). */
  readonly memoryLimitMb?: number;
  /** Execution timeout in ms passed to `createUserWorker` (default: `60_000`). */
  readonly workerTimeoutMs?: number;
  /** Safety ceiling for keeping a capability token alive during long SSE streams (default: `300_000`). */
  readonly maxCapabilityLifetimeMs?: number;
  /** Number of supervisor kills within `circuitWindowMs` that opens the per-site circuit breaker (default: `2`). */
  readonly circuitThreshold?: number;
  /** Sliding window in ms for counting supervisor kills (default: `60_000`). */
  readonly circuitWindowMs?: number;
  /** Cooldown duration in ms during which requests to a tripped site return `503` (default: `30_000`). */
  readonly circuitCooldownMs?: number;
  /** Injectable clock in milliseconds (default: `Date.now`). */
  readonly now?: () => number;
  /**
   * Optional list of read-only public static origins (e.g. public code/CDN buckets) that user
   * isolates may read via `GET`/`HEAD` through the host capability endpoint.
   */
  readonly publicReadOrigins?: readonly string[];
  /** Handler serving `GET`/`HEAD` requests matching `publicReadOrigins`. */
  readonly publicReadFetch?: (request: Request) => Promise<Response>;
}

export type TCapabilityKind = 'store' | 'secrets' | 'database' | 'fetch' | 'telemetry';

export interface ICapabilityDescriptor {
  readonly name: string;
  readonly kind: TCapabilityKind;
}

export interface ICapabilityManifest {
  readonly caps: readonly ICapabilityDescriptor[];
  readonly data: Record<string, unknown>;
}

export interface IWarmIsolate {
  readonly key: string;
  readonly dir: string;
  readonly importMapPath?: string;
  readonly worker: IEdgeRuntimeWorker;
  readonly createdAt?: number;
}

export interface ISecretsBinding {
  get(name: string): Promise<string | null>;
}

export interface ITelemetryBinding {
  emit(events: readonly unknown[]): Promise<void> | void;
}

interface IDenoGlobal {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeTextFile(path: string, data: string): Promise<void>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
}

interface IEdgeRuntimeGlobal {
  userWorkers: {
    create(options: IEdgeRuntimeCreateOptions): Promise<IEdgeRuntimeWorker>;
  };
  applySupabaseTag?(origReq: Request, innerReq: Request): void;
}

const SUPERVISOR_KILL_RE = /\b546\b|cancelled by supervisor|worker.*killed|cpu.*limit|memory.*limit/i;
const STALE_WORKER_RE = /user worker not available|worker.*terminated|already retired|failed to send request to user worker:.*cancelled by supervisor|channel closed|broken pipe/i;
const PRE_SEND_CANCEL_RE = /failed to send request to user worker:.*cancelled by supervisor/i;

const FETCH_CAPABILITY_NAMES = new Set([
  'CALLER_OUTBOUND',
  'PERSONAL_MEMORY',
  'PLATFORM',
  'CODE_IO',
]);

export function classifyCapability(name: string, value: unknown): TCapabilityKind | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (/^(?:STORE|GRANT)_\d+$/.test(name) && typeof candidate.get === 'function' && typeof candidate.list === 'function') {
    return 'store';
  }
  if (name === 'SECRETS' && typeof candidate.get === 'function') {
    return 'secrets';
  }
  if (name === 'DATABASE' && typeof candidate.query === 'function' && typeof candidate.batch === 'function') {
    return 'database';
  }
  if (name === 'TELEMETRY' && typeof candidate.emit === 'function') {
    return 'telemetry';
  }
  if (FETCH_CAPABILITY_NAMES.has(name) && typeof candidate.fetch === 'function') {
    return 'fetch';
  }
  return null;
}

export function buildCapabilityManifest(bindings: Record<string, unknown>): ICapabilityManifest {
  const caps: ICapabilityDescriptor[] = [];
  const data: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(bindings)) {
    const kind = classifyCapability(name, value);
    if (kind) {
      caps.push({ name, kind });
    } else if (value !== undefined) {
      data[name] = value;
    }
  }
  return { caps, data };
}

export function extractSiteKey(isolateName: string): string {
  if (isolateName.startsWith('iso:')) {
    const rest = isolateName.slice(4);
    const bar = rest.indexOf('|');
    if (bar > 0) return rest.slice(0, bar);
  }
  if (isolateName.startsWith('prj:')) {
    const rest = isolateName.slice(4);
    const colon = rest.indexOf(':');
    if (colon > 0) return rest.slice(0, colon);
  }
  return isolateName;
}

export function isSupervisorKillError(error: unknown): boolean {
  const message = Errors.toError(error).message;
  if (PRE_SEND_CANCEL_RE.test(message)) return false;
  return SUPERVISOR_KILL_RE.test(message);
}

export function isStaleWorkerError(error: unknown): boolean {
  if (isSupervisorKillError(error)) return false;
  return STALE_WORKER_RE.test(Errors.toError(error).message);
}

export function capErrorResponse(status: number, error: unknown): Response {
  const normalized = Errors.toError(error);
  return Response.json(
    { error: { name: normalized.name, message: normalized.message } },
    {
      status,
      headers: {
        [VPS_CAP_ERROR_HEADER]: '1',
        'cache-control': 'no-store',
      },
    },
  );
}

/**
 * Default `IEdgeRuntimeHost` implementation bound to `globalThis.EdgeRuntime` and `globalThis.Deno`
 * inside `supabase/edge-runtime`.
 */
export function denoEdgeRuntimeHost(): IEdgeRuntimeHost {
  const denoOf = (): IDenoGlobal => {
    const deno = (globalThis as { readonly Deno?: IDenoGlobal }).Deno;
    if (!deno) throw new VpsRuntimeError('Deno global is unavailable in this runtime');
    return deno;
  };
  const edgeOf = (): IEdgeRuntimeGlobal => {
    const runtime = (globalThis as { readonly EdgeRuntime?: IEdgeRuntimeGlobal }).EdgeRuntime;
    if (!runtime?.userWorkers) {
      throw new VpsRuntimeError('EdgeRuntime.userWorkers is unavailable in this runtime');
    }
    return runtime;
  };
  return {
    createUserWorker: (options) => edgeOf().userWorkers.create(options),
    applySupabaseTag: (origReq, innerReq) => {
      edgeOf().applySupabaseTag?.(origReq, innerReq);
    },
    mkdir: (dirPath, options) => denoOf().mkdir(dirPath, options),
    writeFile: (filePath, data) => (typeof data === 'string'
      ? denoOf().writeTextFile(filePath, data)
      : denoOf().writeFile(filePath, data)),
    rm: async (targetPath, options) => {
      try {
        await denoOf().remove(targetPath, { recursive: options?.recursive });
      } catch (error) {
        if (!options?.force) throw error;
      }
    },
  };
}
