import type { Worker } from 'node:worker_threads';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IWasmModule, TWorkerModule } from '@mosetta/server/types';
import { DevIsolateError, IntersectionLimitError } from './errors';
import { isIntersectionLimitCode, parseLimitErrorMessage } from './limits';

export type TCapabilityKind = 'store' | 'secrets' | 'database' | 'fetch' | 'telemetry';

export interface ICapabilityDescriptor {
  readonly name: string;
  readonly kind: TCapabilityKind;
}

export interface ICapabilityManifest {
  readonly caps: readonly ICapabilityDescriptor[];
  readonly data: Record<string, unknown>;
}

export interface ISecretsBinding {
  get(name: string): Promise<string | null>;
}

export interface IPendingRequest {
  readonly id: number;
  readonly bindings: Record<string, unknown>;
  readonly resolveHead: (response: Response) => void;
  readonly rejectHead: (error: Error) => void;
  readonly clearWallTimer: () => void;
  readonly cleanupAbort: () => void;
  readonly onComplete: () => void;
  headSettled: boolean;
  streamController: ReadableStreamDefaultController<Uint8Array> | null;
}

export interface IWarmIsolate {
  readonly key: string;
  readonly worker: Worker;
  readonly globalOutbound: ICallerFetch | null | undefined;
  readonly ephemeral: boolean;
  readonly pending: Map<number, IPendingRequest>;
  readonly capStreamReaders: Map<number, ReadableStreamDefaultReader<Uint8Array>>;
  dead: boolean;
  evicted: boolean;
}

export interface IWorkerReadyMsg {
  readonly type: 'ready';
}

export interface IWorkerBootErrMsg {
  readonly type: 'boot-err';
  readonly limitCode?: string;
  readonly name?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IWorkerResHeadMsg {
  readonly type: 'res-head';
  readonly id: number;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly hasBody: boolean;
  readonly cpuMs: number;
  readonly subrequests: number;
}

export interface IWorkerResChunkMsg {
  readonly type: 'res-chunk';
  readonly id: number;
  readonly chunk: Uint8Array;
}

export interface IWorkerResEndMsg {
  readonly type: 'res-end';
  readonly id: number;
}

export interface IWorkerResErrMsg {
  readonly type: 'res-err';
  readonly id: number;
  readonly limitCode?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IWorkerReqErrMsg {
  readonly type: 'req-err';
  readonly id: number;
  readonly limitCode?: string;
  readonly name?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IWorkerCapReqMsg {
  readonly type: 'cap-req';
  readonly capId: number;
  readonly reqId: number | null;
  readonly binding: string;
  readonly kind: TCapabilityKind;
  readonly op: string;
  readonly args: Record<string, unknown>;
}

export interface IWorkerCapCancelMsg {
  readonly type: 'cap-cancel';
  readonly capId: number;
}

export type TWorkerMessage
  = | IWorkerReadyMsg
    | IWorkerBootErrMsg
    | IWorkerResHeadMsg
    | IWorkerResChunkMsg
    | IWorkerResEndMsg
    | IWorkerResErrMsg
    | IWorkerReqErrMsg
    | IWorkerCapReqMsg
    | IWorkerCapCancelMsg;

export const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const FETCH_CAPABILITY_NAMES = new Set([
  'CALLER_OUTBOUND',
  'PERSONAL_MEMORY',
  'PLATFORM',
  'CODE_IO',
]);

export function isWasmModule(mod: TWorkerModule): mod is IWasmModule {
  return typeof mod === 'object' && mod !== null && 'wasm' in mod && mod.wasm instanceof ArrayBuffer;
}

export function normalizeModuleRelPath(name: string): string {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new IntersectionLimitError('DISALLOWED_IMPORT', `Unsafe isolate module path: ${name}`);
  }
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new IntersectionLimitError('DISALLOWED_IMPORT', `Unsafe isolate module path segment in: ${name}`);
    }
  }
  return name;
}

export function classifyCapability(name: string, value: unknown): TCapabilityKind | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (/^(?:STORE|GRANT)_\d+$/.test(name) && typeof candidate.get === 'function' && typeof candidate.list === 'function') {
    return 'store';
  }
  if (name === 'TELEMETRY' && typeof candidate.emit === 'function') return 'telemetry';
  if (name === 'SECRETS' && typeof candidate.get === 'function') return 'secrets';
  if (name === 'DATABASE' && typeof candidate.query === 'function' && typeof candidate.batch === 'function') {
    return 'database';
  }
  if (FETCH_CAPABILITY_NAMES.has(name) && typeof candidate.fetch === 'function') return 'fetch';
  return null;
}

export function buildCapabilityManifest(bindings: Record<string, unknown>): ICapabilityManifest {
  const caps: ICapabilityDescriptor[] = [];
  const data: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(bindings)) {
    const kind = classifyCapability(name, value);
    if (kind) {
      caps.push({ name, kind });
    } else if (value !== undefined && typeof value !== 'function') {
      data[name] = value;
    }
  }
  return { caps, data };
}

/** Explicit null denies global fetch. An omitted binding keeps the dev runtime's default transport. */
export function normalizeGlobalOutbound(outbound: unknown): IWarmIsolate['globalOutbound'] {
  if (outbound === null) return null;
  if (typeof outbound === 'object' && 'fetch' in outbound && typeof (outbound as { fetch?: unknown }).fetch === 'function') {
    return outbound as ICallerFetch;
  }
  if (typeof outbound === 'function') {
    const fn = outbound as (request: Request) => Promise<Response>;
    return { fetch: (request: Request) => fn(request) };
  }
  return undefined;
}

export function sanitizeStaticEnv(env: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!env || typeof env !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && typeof value !== 'function') out[key] = value;
  }
  return out;
}

export function isOutOfMemoryWorkerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code === 'ERR_WORKER_OUT_OF_MEMORY') return true;
  const message = error instanceof Error ? error.message : '';
  return /out of memory|reaching memory limit|heap limit/i.test(message);
}

export interface ILimitOrErrorInput {
  readonly limitCode?: string;
  readonly message: string;
  readonly name?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function toLimitOrError(input: ILimitOrErrorInput): Error {
  if (isIntersectionLimitCode(input.limitCode)) {
    return new IntersectionLimitError(input.limitCode, input.message, input.details);
  }
  const parsed = parseLimitErrorMessage(input.message);
  if (parsed) {
    return new IntersectionLimitError(parsed.code, parsed.message, input.details);
  }
  return new DevIsolateError('ISOLATE_WORKER_ERROR', input.message, {
    name: input.name,
    details: input.details,
  });
}

export interface ISerializedCapResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array | null;
}

export async function serializeResponseForCap(response: Response): Promise<ISerializedCapResponse> {
  const headers: [string, string][] = [...response.headers.entries()];
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, statusText: response.statusText, headers, body: null };
  }
  return {
    status: response.status,
    statusText: response.statusText,
    headers,
    body: new Uint8Array(await response.arrayBuffer()),
  };
}
