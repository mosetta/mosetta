import { AsyncLocalStorage } from 'node:async_hooks';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IWorkerCode, IWorkerLoader, IWorkerStub, IWasmModule, TWorkerModule } from '@mosetta/server/types';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';

const rootRequestStorage = new AsyncLocalStorage<Request>();

/** Preserves the original edge-runtime incoming Request (with its native supabaseTag) across cloned/in-process Requests. */
export function runWithRootRequest<T>(request: Request, fn: () => T): T {
  return rootRequestStorage.run(request, fn);
}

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
  readonly noModuleCache?: boolean;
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
  /** Base directory where materialized user worker modules are written (default: `'/tmp/mosetta-isolates'`). */
  readonly isolatesDir?: string;
  /** Maximum number of warm isolates retained in the LRU cache (default: `64`). */
  readonly maxWarmIsolates?: number;
  /** Localhost port serving `/__mosetta_vps_cap__` (default: `9000`). */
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

type TCapabilityKind = 'store' | 'secrets' | 'database' | 'fetch';

interface ICapabilityDescriptor {
  readonly name: string;
  readonly kind: TCapabilityKind;
}

interface ICapabilityManifest {
  readonly caps: readonly ICapabilityDescriptor[];
  readonly data: Record<string, unknown>;
}

interface IActiveCapabilityEntry {
  readonly bindings: Record<string, unknown>;
  readonly manifest: ICapabilityManifest;
  readonly createdAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface IWarmIsolate {
  readonly key: string;
  readonly dir: string;
  readonly importMapPath?: string;
  readonly worker: IEdgeRuntimeWorker;
}

interface ICircuitState {
  kills: number[];
  openUntil: number;
}

interface ISecretsBinding {
  get(name: string): Promise<string | null>;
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

const DEFAULT_ISOLATES_DIR = '/var/lib/mosetta/isolates';
const DEFAULT_MAX_WARM = 64;
const DEFAULT_CAP_PORT = 9000;
const DEFAULT_MEMORY_LIMIT_MB = 128;
const DEFAULT_WORKER_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CAP_LIFETIME_MS = 300_000;
const DEFAULT_CIRCUIT_THRESHOLD = 2;
const DEFAULT_CIRCUIT_WINDOW_MS = 60_000;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_META_HEADER_BYTES = 16_384;
const SUPERVISOR_KILL_RE = /\b546\b|cancelled by supervisor|worker.*killed|cpu.*limit|memory.*limit/i;
const STALE_WORKER_RE = /user worker not available|worker.*terminated|channel closed|broken pipe/i;

const FETCH_CAPABILITY_NAMES = new Set([
  'CALLER_OUTBOUND',
  'PERSONAL_MEMORY',
  'PLATFORM',
  'CODE_IO',
]);

function isWasmModule(mod: TWorkerModule): mod is IWasmModule {
  return typeof mod === 'object' && mod !== null && 'wasm' in mod && mod.wasm instanceof ArrayBuffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomCapToken(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

async function hashName(name: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name));
  return bytesToHex(new Uint8Array(digest)).slice(0, 32);
}

function validateModuleFilename(name: string): string {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error(`Unsafe isolate module path: ${name}`);
  }
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Unsafe isolate module path segment in: ${name}`);
    }
  }
  return name;
}

function encodeRpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __mosetta_vps_b64__: bytesToBase64(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { __mosetta_vps_b64__: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      __mosetta_vps_b64__: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  if (Array.isArray(value)) {
    return value.map(encodeRpcValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = encodeRpcValue(v);
    }
    return out;
  }
  return value;
}

function decodeRpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeRpcValue);
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (Object.keys(rec).length === 1 && typeof rec.__mosetta_vps_b64__ === 'string') {
      return base64ToBytes(rec.__mosetta_vps_b64__);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = decodeRpcValue(v);
    }
    return out;
  }
  return value;
}

function classifyCapability(name: string, value: unknown): TCapabilityKind | null {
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
  if (FETCH_CAPABILITY_NAMES.has(name) && typeof candidate.fetch === 'function') {
    return 'fetch';
  }
  return null;
}

function buildCapabilityManifest(bindings: Record<string, unknown>): ICapabilityManifest {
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

function extractSiteKey(isolateName: string): string {
  if (isolateName.startsWith('iso:')) {
    const rest = isolateName.slice(4);
    const bar = rest.indexOf('|');
    if (bar > 0) return rest.slice(0, bar);
  }
  return isolateName;
}

function isSupervisorKillError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return SUPERVISOR_KILL_RE.test(message);
}

function isStaleWorkerError(error: unknown): boolean {
  if (isSupervisorKillError(error)) return false;
  const message = error instanceof Error ? error.message : String(error);
  return STALE_WORKER_RE.test(message);
}

function capErrorResponse(status: number, error: unknown): Response {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return Response.json(
    { error: { name, message } },
    {
      status,
      headers: {
        [VPS_CAP_ERROR_HEADER]: '1',
        'cache-control': 'no-store',
      },
    },
  );
}

const RESERVED_HARNESS_FILES = new Set([
  '__mosetta_guard.ts',
  'index.ts',
  'mosetta_glue.js',
  'import_map.json',
]);

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Returns `true` when `rawUrl` targets a non-HTTP(S) scheme, loopback, RFC 1918 private network,
 * link-local / cloud metadata address, IPv6 ULA/link-local/loopback, single-label Docker service
 * hostname, or `*.internal` / `*.local` / `*.localhost` / `*.docker.internal` domain.
 */
export function isBlockedInternalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
    if (ipv6 === '::' || ipv6 === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv6);
    if (mappedDot) {
      return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}

function renderDenoGuardSource(
  capPort: number,
  publicReadOrigins: readonly string[],
  publicReadToken: string,
): string {
  const capEndpoint = `http://127.0.0.1:${capPort}${VPS_CAPABILITY_PATH}`;
  return `const rawFetch = globalThis.fetch.bind(globalThis);
const CAP_URL = ${JSON.stringify(capEndpoint)};
const PUBLIC_READ_ORIGINS = new Set<string>(${JSON.stringify(publicReadOrigins)});
const PUBLIC_READ_TOKEN = ${JSON.stringify(publicReadToken)};

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isBlockedInternalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
    if (ipv6 === '::' || ipv6 === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDot = /^::ffff:(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(ipv6);
    if (mappedDot) {
      return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;

  const ipv4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}

function isPublicReadOriginUrl(rawUrl: string): boolean {
  if (PUBLIC_READ_ORIGINS.size === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return PUBLIC_READ_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const rawUrl = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
  const method = ((init?.method ?? (input instanceof Request ? input.method : undefined)) || 'GET').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && isPublicReadOriginUrl(rawUrl)) {
    const capHeaders = new Headers();
    capHeaders.set(${JSON.stringify(VPS_CAP_TOKEN_HEADER)}, PUBLIC_READ_TOKEN);
    capHeaders.set(${JSON.stringify(VPS_CAP_OP_HEADER)}, 'public-read');
    capHeaders.set(${JSON.stringify(VPS_CAP_FETCH_METHOD_HEADER)}, method);
    capHeaders.set(${JSON.stringify(VPS_CAP_FETCH_URL_HEADER)}, rawUrl);
    return rawFetch(CAP_URL, { method: 'POST', headers: capHeaders });
  }
  if (isBlockedInternalUrl(rawUrl)) {
    return Promise.reject(new TypeError('Blocked internal network fetch: ' + rawUrl));
  }
  return rawFetch(input, init);
}

Object.defineProperty(globalThis, 'fetch', {
  value: guardedFetch,
  writable: false,
  configurable: false,
});

export function capFetch(init?: RequestInit): Promise<Response> {
  return rawFetch(CAP_URL, init);
}
`;
}

function renderDenoEntrySource(staticEnv: Record<string, unknown>): string {
  const serializedEnv = JSON.stringify(staticEnv);
  return `import { capFetch } from './__mosetta_guard.ts';
import glue from './mosetta_glue.js';

const STATIC_ENV = ${serializedEnv};

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function encodeVal(v) {
  if (v instanceof Uint8Array) return { __mosetta_vps_b64__: bytesToB64(v) };
  if (v instanceof ArrayBuffer) return { __mosetta_vps_b64__: bytesToB64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { __mosetta_vps_b64__: bytesToB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map(encodeVal);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = encodeVal(val);
    return out;
  }
  return v;
}

function decodeVal(v) {
  if (Array.isArray(v)) return v.map(decodeVal);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && typeof v.__mosetta_vps_b64__ === 'string') return b64ToBytes(v.__mosetta_vps_b64__);
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = decodeVal(val);
    return out;
  }
  return v;
}

function decodeBase64UrlJson(encoded) {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  return JSON.parse(new TextDecoder().decode(b64ToBytes(padded)));
}

async function assertNotCapError(res) {
  if (res.headers.get(${JSON.stringify(VPS_CAP_ERROR_HEADER)}) === '1') {
    const body = await res.json().catch(() => null);
    const message = body?.error?.message ?? ('Capability call failed (' + res.status + ')');
    throw new Error(message);
  }
  return res;
}

function makeStoreProxy(token, binding) {
  const baseHeaders = (op) => ({
    ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
    ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
    ${JSON.stringify(VPS_CAP_OP_HEADER)}: op,
  });
  return {
    async get(key) {
      const res = await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('get'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key },
      });
      return assertNotCapError(res);
    },
    async conditionalGet(key, etag) {
      const headers = { ...baseHeaders('conditionalGet'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key };
      if (etag !== null && etag !== undefined) headers[${JSON.stringify(VPS_CAP_ETAG_HEADER)}] = etag;
      const res = await capFetch({ method: 'POST', headers });
      return assertNotCapError(res);
    },
    async list(prefix) {
      const res = await assertNotCapError(await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('list'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: prefix },
      }));
      return res.json();
    },
    async put(key, body, meta) {
      const isText = typeof body === 'string';
      const headers = {
        ...baseHeaders('put'),
        ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key,
        ${JSON.stringify(VPS_CAP_BODY_TYPE_HEADER)}: isText ? 'text' : 'binary',
      };
      if (meta !== undefined) headers[${JSON.stringify(VPS_CAP_PUT_META_HEADER)}] = JSON.stringify(meta);
      const res = await capFetch({ method: 'POST', headers, body });
      return assertNotCapError(res);
    },
    async delete(key) {
      const res = await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('delete'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key },
      });
      return assertNotCapError(res);
    },
  };
}

function makeSecretsProxy(token, binding) {
  return {
    async get(name) {
      const res = await assertNotCapError(await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'get',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name }),
      }));
      const data = await res.json();
      return data.value ?? null;
    },
  };
}

function makeDatabaseProxy(token, binding) {
  const call = async (op, payload) => {
    const res = await assertNotCapError(await capFetch({
      method: 'POST',
      headers: {
        ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
        ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
        ${JSON.stringify(VPS_CAP_OP_HEADER)}: op,
        'content-type': 'application/json',
      },
      body: JSON.stringify(encodeVal(payload)),
    }));
    return decodeVal(await res.json());
  };
  return {
    query: (sql, params) => call('query', { sql, params }),
    batch: (statements) => call('batch', { statements }),
    migrate: (migrations) => call('migrate', { migrations }),
  };
}

function makeFetchProxy(token, binding) {
  return {
    async fetch(input, init) {
      const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
      const body = hasBody ? await req.arrayBuffer() : undefined;
      const res = await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'fetch',
          ${JSON.stringify(VPS_CAP_FETCH_METHOD_HEADER)}: req.method,
          ${JSON.stringify(VPS_CAP_FETCH_URL_HEADER)}: req.url,
          ${JSON.stringify(VPS_CAP_FETCH_HEADERS_HEADER)}: JSON.stringify([...req.headers.entries()]),
        },
        ...(body !== undefined ? { body } : {}),
      });
      return assertNotCapError(res);
    },
  };
}

function buildBindings(token, manifest) {
  const bindings = { ...(manifest?.data ?? {}) };
  for (const cap of manifest?.caps ?? []) {
    if (cap.kind === 'store') bindings[cap.name] = makeStoreProxy(token, cap.name);
    else if (cap.kind === 'secrets') bindings[cap.name] = makeSecretsProxy(token, cap.name);
    else if (cap.kind === 'database') bindings[cap.name] = makeDatabaseProxy(token, cap.name);
    else if (cap.kind === 'fetch') bindings[cap.name] = makeFetchProxy(token, cap.name);
  }
  return bindings;
}

Deno.serve(async (request) => {
  const token = request.headers.get(${JSON.stringify(VPS_CAP_TOKEN_HEADER)});
  const metaHeader = request.headers.get(${JSON.stringify(VPS_CAP_META_HEADER)});
  const headers = new Headers(request.headers);
  headers.delete(${JSON.stringify(VPS_CAP_TOKEN_HEADER)});
  headers.delete(${JSON.stringify(VPS_CAP_META_HEADER)});
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const cleanReq = new Request(request.url, {
    method: request.method,
    headers,
    ...(hasBody ? { body: request.body } : {}),
  });

  let manifest = { caps: [], data: {} };
  if (metaHeader) {
    manifest = decodeBase64UrlJson(metaHeader);
  } else if (token) {
    const res = await assertNotCapError(await capFetch({
      method: 'POST',
      headers: {
        ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
        ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'init',
      },
    }));
    manifest = await res.json();
  }

  const bindings = token ? buildBindings(token, manifest) : {};
  const ctx = {
    props: { bindings },
    waitUntil(promise) {
      globalThis.EdgeRuntime?.waitUntil?.(promise);
    },
  };
  return glue.fetch(cleanReq, STATIC_ENV, ctx);
});
`;
}

/**
 * Default `IEdgeRuntimeHost` implementation bound to `globalThis.EdgeRuntime` and `globalThis.Deno`
 * inside `supabase/edge-runtime`.
 */
export function denoEdgeRuntimeHost(): IEdgeRuntimeHost {
  const denoOf = (): IDenoGlobal => {
    const deno = (globalThis as { readonly Deno?: IDenoGlobal }).Deno;
    if (!deno) throw new Error('Deno global is unavailable in this runtime');
    return deno;
  };
  const edgeOf = (): IEdgeRuntimeGlobal => {
    const runtime = (globalThis as { readonly EdgeRuntime?: IEdgeRuntimeGlobal }).EdgeRuntime;
    if (!runtime?.userWorkers) throw new Error('EdgeRuntime.userWorkers is unavailable in this runtime');
    return runtime;
  };
  return {
    createUserWorker: (options) => edgeOf().userWorkers.create(options),
    applySupabaseTag: (origReq, innerReq) => {
      edgeOf().applySupabaseTag?.(origReq, innerReq);
    },
    mkdir: (dirPath, options) => denoOf().mkdir(dirPath, options),
    writeFile: (filePath, data) => typeof data === 'string'
      ? denoOf().writeTextFile(filePath, data)
      : denoOf().writeFile(filePath, data),
    rm: async (targetPath, options) => {
      try {
        await denoOf().remove(targetPath, { recursive: options?.recursive });
      } catch (error) {
        if (!options?.force) throw error;
      }
    },
  };
}

/**
 * Layer 1 `IWorkerLoader` implementation over `supabase/edge-runtime` user workers.
 *
 * - Materializes `IWorkerCode` modules (including `.wasm` wrappers + import map) into `${isolatesDir}/${hash}`.
 * - Bridges per-request capabilities over loopback HTTP (`/__mosetta_vps_cap__`).
 * - Preserves capability tokens for the full lifetime of streaming SSE responses.
 * - Bounds warm isolates via LRU eviction and protects neighbors via a per-site `546` circuit breaker.
 */
export class EdgeRuntimeWorkerLoader implements IWorkerLoader {
  private readonly isolatesDir: string;

  private readonly maxWarmIsolates: number;

  private readonly capPort: number;

  private readonly memoryLimitMb: number;

  private readonly workerTimeoutMs: number;

  private readonly maxCapabilityLifetimeMs: number;

  private readonly circuitThreshold: number;

  private readonly circuitWindowMs: number;

  private readonly circuitCooldownMs: number;

  private readonly now: () => number;

  private readonly publicReadOrigins: readonly string[];

  private readonly publicReadOriginSet: ReadonlySet<string>;

  private readonly publicReadFetch?: (request: Request) => Promise<Response>;

  private readonly publicReadToken: string;

  private readonly warm = new Map<string, IWarmIsolate>();

  private readonly activeCapabilities = new Map<string, IActiveCapabilityEntry>();

  private readonly circuits = new Map<string, ICircuitState>();

  constructor(
    private readonly host: IEdgeRuntimeHost = denoEdgeRuntimeHost(),
    options: IEdgeRuntimeLoaderOptions = {},
  ) {
    this.isolatesDir = (options.isolatesDir ?? DEFAULT_ISOLATES_DIR).replace(/\/+$/, '');
    this.maxWarmIsolates = Math.max(1, options.maxWarmIsolates ?? DEFAULT_MAX_WARM);
    this.capPort = options.capPort ?? DEFAULT_CAP_PORT;
    this.memoryLimitMb = options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
    this.workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    this.maxCapabilityLifetimeMs = Math.max(1_000, options.maxCapabilityLifetimeMs ?? DEFAULT_MAX_CAP_LIFETIME_MS);
    this.circuitThreshold = Math.max(1, options.circuitThreshold ?? DEFAULT_CIRCUIT_THRESHOLD);
    this.circuitWindowMs = Math.max(1_000, options.circuitWindowMs ?? DEFAULT_CIRCUIT_WINDOW_MS);
    this.circuitCooldownMs = Math.max(1_000, options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
    this.now = options.now ?? Date.now;
    const normalizedOrigins: string[] = [];
    for (const raw of options.publicReadOrigins ?? []) {
      try {
        const origin = new URL(raw).origin;
        if (!normalizedOrigins.includes(origin)) normalizedOrigins.push(origin);
      } catch {
        // Ignore invalid origin entries.
      }
    }
    this.publicReadOrigins = normalizedOrigins;
    this.publicReadOriginSet = new Set(normalizedOrigins);
    this.publicReadFetch = options.publicReadFetch;
    this.publicReadToken = randomCapToken();
  }

  /** Number of currently cached warm isolates. */
  get warmIsolateCount(): number {
    return this.warm.size;
  }

  /** Number of active per-request capability tokens (including open SSE streams). */
  get activeCapabilityCount(): number {
    return this.activeCapabilities.size;
  }

  /** Lists warm isolate keys in LRU order (oldest first). */
  warmIsolateKeys(): string[] {
    return [...this.warm.keys()];
  }

  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub {
    return this.createStub(name, factory, false);
  }

  load(code: IWorkerCode): IWorkerStub {
    const ephemeralName = `once:${crypto.randomUUID()}`;
    return this.createStub(ephemeralName, () => code, true);
  }

  /**
   * Handles internal loopback capability invocations (`POST /__mosetta_vps_cap__`) from user workers.
   */
  async handleCapabilityRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return capErrorResponse(405, new Error('Method not allowed'));
    }
    const token = request.headers.get(VPS_CAP_TOKEN_HEADER);
    if (!token) {
      return capErrorResponse(403, new Error('Missing capability token'));
    }

    const op = request.headers.get(VPS_CAP_OP_HEADER) ?? '';
    if (op === 'public-read' && token === this.publicReadToken && this.publicReadFetch) {
      const method = (request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) ?? 'GET').toUpperCase();
      const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) ?? '';
      if (method !== 'GET' && method !== 'HEAD') {
        return capErrorResponse(403, new Error('Public read only allows GET or HEAD'));
      }
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        return capErrorResponse(400, new Error('Invalid public read URL'));
      }
      if (!this.publicReadOriginSet.has(parsed.origin)) {
        return capErrorResponse(403, new Error('Origin is not allowed for public read'));
      }
      try {
        return await this.publicReadFetch(new Request(parsed.href, { method }));
      } catch (error) {
        return capErrorResponse(502, error);
      }
    }

    const entry = this.activeCapabilities.get(token);
    if (!entry) {
      return capErrorResponse(403, new Error('Invalid or expired capability token'));
    }

    if (op === 'init') {
      return Response.json(entry.manifest, { headers: { 'cache-control': 'no-store' } });
    }

    const bindingName = request.headers.get(VPS_CAP_BINDING_HEADER) ?? '';
    const target = entry.bindings[bindingName];
    const kind = classifyCapability(bindingName, target);
    if (!kind || !target) {
      return capErrorResponse(403, new Error(`Capability "${bindingName}" is not granted`));
    }

    try {
      if (kind === 'store') {
        return await this.handleStoreCapability(target as IStoreCapability, op, request);
      }
      if (kind === 'secrets') {
        return await this.handleSecretsCapability(target as ISecretsBinding, op, request);
      }
      if (kind === 'database') {
        return await this.handleDatabaseCapability(target as IDatabaseRpc, op, request);
      }
      return await this.handleFetchCapability(target as ICallerFetch, op, request);
    } catch (error) {
      return capErrorResponse(400, error);
    }
  }

  /** Releases all active capability timers (useful for graceful shutdown and test teardown). */
  dispose(): void {
    for (const entry of this.activeCapabilities.values()) {
      clearTimeout(entry.timer);
    }
    this.activeCapabilities.clear();
  }

  private createStub(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): IWorkerStub {
    const siteKey = extractSiteKey(name);
    return {
      getEntrypoint: (_entryName?: string, options?: { readonly props: Record<string, unknown> }) => ({
        fetch: async (origReq: Request): Promise<Response> => {
          const circuitBlocked = this.checkCircuit(siteKey);
          if (circuitBlocked) return circuitBlocked;

          const bindingsRaw = options?.props?.bindings;
          const bindings = bindingsRaw && typeof bindingsRaw === 'object' && !Array.isArray(bindingsRaw)
            ? bindingsRaw as Record<string, unknown>
            : {};

          const wasWarm = !ephemeral && this.warm.has(name);
          let isolate = await this.getOrCreateWorker(name, factory, ephemeral);
          const token = randomCapToken();
          const manifest = buildCapabilityManifest(bindings);
          const release = this.registerCapability(token, bindings, manifest);

          const headers = new Headers(origReq.headers);
          // Never negotiate response compression on the internal main->user worker hop:
          // main-worker callers (e.g. withLook, releaseSources, MCP, serviceCall) parse
          // response.json()/text() directly, while external HTTP compression is handled
          // by the outer Deno/Caddy edge.
          headers.set('accept-encoding', 'identity');
          headers.set(VPS_CAP_TOKEN_HEADER, token);
          const metaJson = JSON.stringify(manifest);
          const metaBytes = new TextEncoder().encode(metaJson);
          if (metaBytes.byteLength <= MAX_META_HEADER_BYTES) {
            headers.set(VPS_CAP_META_HEADER, toBase64Url(metaBytes));
          } else {
            headers.delete(VPS_CAP_META_HEADER);
          }

          const hasBody = origReq.method !== 'GET' && origReq.method !== 'HEAD';
          // Buffer body bytes when hitting a cached warm isolate so an idle-expired
          // edge-runtime worker can be transparently respawned and retried once.
          const bufferedBody = hasBody && wasWarm && origReq.body
            ? new Uint8Array(await origReq.arrayBuffer())
            : undefined;
          const buildInnerReq = (): Request => {
            const innerReq = new Request(origReq.url, {
              method: origReq.method,
              headers: new Headers(headers),
              ...(hasBody ? { body: bufferedBody ?? origReq.body } : {}),
            });
            const tagSource = rootRequestStorage.getStore() ?? origReq;
            this.host.applySupabaseTag(tagSource, innerReq);
            return innerReq;
          };

          let response: Response;
          try {
            response = await isolate.worker.fetch(buildInnerReq());
          } catch (error) {
            if (wasWarm && isStaleWorkerError(error)) {
              // The supervisor evicted an idle user worker; respawn and retry once.
              this.warm.delete(name);
              try {
                isolate = await this.respawnWarmWorker(isolate, name, factory);
                response = await isolate.worker.fetch(buildInnerReq());
              } catch (retryError) {
                this.warm.delete(name);
                release();
                if (isSupervisorKillError(retryError)) {
                  this.recordSupervisorKill(siteKey);
                }
                throw retryError;
              }
            } else {
              if (!ephemeral && isStaleWorkerError(error)) {
                this.warm.delete(name);
              }
              release();
              if (isSupervisorKillError(error)) {
                this.recordSupervisorKill(siteKey);
              }
              if (ephemeral) {
                await this.host.rm(isolate.dir, { recursive: true, force: true }).catch(() => undefined);
              }
              throw error;
            }
          }

          if (response.status === 546) {
            this.recordSupervisorKill(siteKey);
          }

          const finish = () => {
            release();
            if (ephemeral) {
              void this.host.rm(isolate.dir, { recursive: true, force: true }).catch(() => undefined);
            }
          };

          if (!response.body) {
            finish();
            return response;
          }

          // Keep the capability token alive until the streaming body (e.g. SSE ServerStreamAction) completes or cancels.
          const reader = response.body.getReader();
          const wrappedBody = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const next = await reader.read();
                if (next.done) {
                  finish();
                  controller.close();
                  return;
                }
                controller.enqueue(next.value);
              } catch (error) {
                finish();
                controller.error(error);
              }
            },
            async cancel(reason) {
              finish();
              await reader.cancel(reason).catch(() => undefined);
            },
          });

          return new Response(wrappedBody, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        },
      }),
    };
  }

  private registerCapability(
    token: string,
    bindings: Record<string, unknown>,
    manifest: ICapabilityManifest,
  ): () => void {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const held = this.activeCapabilities.get(token);
      if (held) {
        clearTimeout(held.timer);
        this.activeCapabilities.delete(token);
      }
    };
    const timer = setTimeout(release, this.maxCapabilityLifetimeMs);
    const unrefable = timer as unknown as { unref?: () => void };
    if (typeof unrefable.unref === 'function') {
      unrefable.unref();
    }
    this.activeCapabilities.set(token, {
      bindings,
      manifest,
      createdAt: this.now(),
      timer,
    });
    return release;
  }

  private checkCircuit(siteKey: string): Response | null {
    const state = this.circuits.get(siteKey);
    if (!state) return null;
    const at = this.now();
    if (state.openUntil > at) {
      const retryAfterSeconds = Math.max(1, Math.ceil((state.openUntil - at) / 1000));
      return new Response(
        'mosetta vps: isolate temporarily paused after repeated supervisor kills',
        {
          status: 503,
          headers: {
            'retry-after': String(retryAfterSeconds),
            'cache-control': 'no-store',
          },
        },
      );
    }
    return null;
  }

  private recordSupervisorKill(siteKey: string): void {
    const at = this.now();
    const cutoff = at - this.circuitWindowMs;
    const state = this.circuits.get(siteKey) ?? { kills: [], openUntil: 0 };
    state.kills = state.kills.filter((ts) => ts > cutoff);
    state.kills.push(at);
    if (state.kills.length >= this.circuitThreshold) {
      state.openUntil = at + this.circuitCooldownMs;
      state.kills = [];
    }
    this.circuits.set(siteKey, state);
  }

  private async getOrCreateWorker(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    if (!ephemeral) {
      const existing = this.warm.get(name);
      if (existing) {
        this.warm.delete(name);
        this.warm.set(name, existing);
        return existing;
      }
    }

    const code = await factory();
    const hash = await hashName(name);
    const dir = `${this.isolatesDir}/${hash}`;
    const importMapPath = await this.materializeIsolate(dir, code);
    const worker = await this.host.createUserWorker({
      servicePath: dir,
      memoryLimitMb: this.memoryLimitMb,
      workerTimeoutMs: this.workerTimeoutMs,
      noModuleCache: ephemeral,
      forceCreate: ephemeral,
      ...(importMapPath ? { importMapPath } : {}),
    });

    const entry: IWarmIsolate = { key: name, dir, importMapPath, worker };
    if (!ephemeral) {
      this.warm.set(name, entry);
      while (this.warm.size > this.maxWarmIsolates) {
        const oldestKey = this.warm.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.warm.get(oldestKey);
        this.warm.delete(oldestKey);
        if (evicted) {
          void this.host.rm(evicted.dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
    return entry;
  }

  private async respawnWarmWorker(
    previous: IWarmIsolate,
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
  ): Promise<IWarmIsolate> {
    try {
      const worker = await this.host.createUserWorker({
        servicePath: previous.dir,
        memoryLimitMb: this.memoryLimitMb,
        workerTimeoutMs: this.workerTimeoutMs,
        noModuleCache: false,
        forceCreate: true,
        ...(previous.importMapPath ? { importMapPath: previous.importMapPath } : {}),
      });
      const respawned: IWarmIsolate = {
        key: name,
        dir: previous.dir,
        importMapPath: previous.importMapPath,
        worker,
      };
      this.warm.set(name, respawned);
      return respawned;
    } catch {
      return this.getOrCreateWorker(name, factory, false);
    }
  }

  private async materializeIsolate(dir: string, code: IWorkerCode): Promise<string | undefined> {
    await this.host.mkdir(dir, { recursive: true });
    const createdDirs = new Set<string>([dir]);
    const ensureParent = async (relativeFile: string): Promise<void> => {
      const slash = relativeFile.lastIndexOf('/');
      if (slash <= 0) return;
      const parent = `${dir}/${relativeFile.slice(0, slash)}`;
      if (createdDirs.has(parent)) return;
      await this.host.mkdir(parent, { recursive: true });
      createdDirs.add(parent);
    };

    const mainModule = code.mainModule || 'index.js';
    const wasmImports: Record<string, string> = {};

    for (const [rawName, mod] of Object.entries(code.modules)) {
      const safeName = validateModuleFilename(rawName);
      if (safeName === mainModule) {
        if (typeof mod !== 'string') {
          throw new Error(`Main module "${mainModule}" must be JavaScript source`);
        }
        // Preserve the original universal glue untouched under mosetta_glue.js.
        await this.host.writeFile(`${dir}/mosetta_glue.js`, mod);
        continue;
      }
      if (RESERVED_HARNESS_FILES.has(safeName)) {
        throw new Error(`Isolate module collides with reserved harness file: ${safeName}`);
      }

      await ensureParent(safeName);
      if (isWasmModule(mod)) {
        const wasmBytes = new Uint8Array(mod.wasm);
        await this.host.writeFile(`${dir}/${safeName}`, wasmBytes);
        const wrapperName = `${safeName}.mjs`;
        const fileBasename = safeName.includes('/') ? safeName.slice(safeName.lastIndexOf('/') + 1) : safeName;
        const wrapperSource = `const bytes = Deno.readFileSync(new URL(${JSON.stringify(`./${fileBasename}`)}, import.meta.url));\nexport default new WebAssembly.Module(bytes);\n`;
        await this.host.writeFile(`${dir}/${wrapperName}`, wrapperSource);
        wasmImports[`./${safeName}`] = `./${wrapperName}`;
      } else {
        await this.host.writeFile(`${dir}/${safeName}`, mod);
      }
    }

    let importMapPath: string | undefined;
    if (Object.keys(wasmImports).length > 0) {
      importMapPath = `${dir}/import_map.json`;
      await this.host.writeFile(importMapPath, JSON.stringify({ imports: wasmImports }, null, 2));
    }

    const staticEnv = code.env && typeof code.env === 'object' ? code.env : {};
    await this.host.writeFile(
      `${dir}/__mosetta_guard.ts`,
      renderDenoGuardSource(this.capPort, this.publicReadOrigins, this.publicReadToken),
    );
    await this.host.writeFile(`${dir}/index.ts`, renderDenoEntrySource(staticEnv));
    return importMapPath;
  }

  private async handleStoreCapability(
    store: IStoreCapability,
    op: string,
    request: Request,
  ): Promise<Response> {
    const key = request.headers.get(VPS_CAP_KEY_HEADER) ?? '';
    if (op === 'get') {
      return store.get(key);
    }
    if (op === 'conditionalGet') {
      const etag = request.headers.get(VPS_CAP_ETAG_HEADER);
      return store.conditionalGet(key, etag);
    }
    if (op === 'list') {
      const listed = await store.list(key);
      return Response.json(listed, { headers: { 'cache-control': 'no-store' } });
    }
    if (op === 'put') {
      const bodyType = request.headers.get(VPS_CAP_BODY_TYPE_HEADER);
      const body: string | Uint8Array = bodyType === 'text'
        ? await request.text()
        : new Uint8Array(await request.arrayBuffer());
      const rawMeta = request.headers.get(VPS_CAP_PUT_META_HEADER);
      const meta = rawMeta ? JSON.parse(rawMeta) as IPutMeta : undefined;
      return store.put(key, body, meta);
    }
    if (op === 'delete') {
      return store.delete(key);
    }
    return capErrorResponse(400, new Error(`Unknown store capability operation: ${op}`));
  }

  private async handleSecretsCapability(
    secrets: ISecretsBinding,
    op: string,
    request: Request,
  ): Promise<Response> {
    if (op !== 'get') {
      return capErrorResponse(400, new Error(`Unknown secrets capability operation: ${op}`));
    }
    const payload = await request.json() as { name?: unknown };
    if (typeof payload?.name !== 'string') {
      return capErrorResponse(400, new Error('Secrets get requires a string name'));
    }
    const value = await secrets.get(payload.name);
    return Response.json({ value }, { headers: { 'cache-control': 'no-store' } });
  }

  private async handleDatabaseCapability(
    db: IDatabaseRpc,
    op: string,
    request: Request,
  ): Promise<Response> {
    const raw = decodeRpcValue(await request.json()) as Record<string, unknown>;
    if (op === 'query') {
      const sql = raw.sql;
      const params = raw.params;
      if (typeof sql !== 'string' || !Array.isArray(params)) {
        return capErrorResponse(400, new Error('Database query requires sql and params'));
      }
      const result = await db.query(sql, params);
      return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
    }
    if (op === 'batch') {
      const statements = raw.statements;
      if (!Array.isArray(statements)) {
        return capErrorResponse(400, new Error('Database batch requires statements array'));
      }
      const result = await db.batch(statements as readonly IDatabaseStatement[]);
      return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
    }
    if (op === 'migrate') {
      const migrations = raw.migrations;
      if (!Array.isArray(migrations)) {
        return capErrorResponse(400, new Error('Database migrate requires migrations array'));
      }
      const result = await db.migrate(migrations as readonly IMigration[]);
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    }
    return capErrorResponse(400, new Error(`Unknown database capability operation: ${op}`));
  }

  private async handleFetchCapability(
    fetcher: ICallerFetch,
    op: string,
    request: Request,
  ): Promise<Response> {
    if (op !== 'fetch') {
      return capErrorResponse(400, new Error(`Unknown fetch capability operation: ${op}`));
    }
    const method = request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) || 'GET';
    const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) || '';
    if (!targetUrl) {
      return capErrorResponse(400, new Error('Fetch capability call missing target URL'));
    }
    const rawHeaders = request.headers.get(VPS_CAP_FETCH_HEADERS_HEADER);
    const headers = new Headers();
    if (rawHeaders) {
      const entries = JSON.parse(rawHeaders) as readonly [string, string][];
      for (const [k, v] of entries) {
        headers.append(k, v);
      }
    }
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = hasBody ? await request.arrayBuffer() : undefined;
    const forwarded = new Request(targetUrl, {
      method,
      headers,
      ...(body && body.byteLength > 0 ? { body } : {}),
    });
    return fetcher.fetch(forwarded);
  }
}
