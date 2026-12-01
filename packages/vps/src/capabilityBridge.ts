// Layer 1 VPS capability bridge invariants:
// - User Deno isolates never receive raw S3, database, or secret credentials; every privileged
//   operation crosses this loopback HTTP bridge (`POST /__mosetta_vps_cap__`) with a random per-request token.
// - A capability token MUST remain registered until the response body / SSE stream finishes or its
//   `AbortSignal` fires (never released on response-header arrival), bounded by `maxCapabilityLifetimeMs`.
// - Zero Durable Objects or sticky in-memory tenant state: tokens are ephemeral per HTTP invocation.
import { Errors } from '@mosetta/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import {
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
  capErrorResponse,
  classifyCapability,
} from './edgeRuntimeTypes';
import type { ICapabilityManifest, ISecretsBinding } from './edgeRuntimeTypes';
import { VpsRuntimeError } from './errors';
import { decodeRpcValue, encodeRpcValue, randomToken } from './vpsEncoding';

export interface ICapabilityBridgeOptions {
  readonly maxCapabilityLifetimeMs: number;
  readonly now: () => number;
  readonly publicReadOrigins: readonly string[];
  readonly publicReadFetch?: (request: Request) => Promise<Response>;
}

interface IActiveCapabilityEntry {
  readonly bindings: Record<string, unknown>;
  readonly manifest: ICapabilityManifest;
  readonly createdAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Manages per-request capability tokens and dispatches loopback HTTP capability calls
 * (`POST /__mosetta_vps_cap__`) from Deno user isolates to host capabilities.
 */
export class CapabilityBridge {
  readonly publicReadToken: string;

  private readonly maxCapabilityLifetimeMs: number;

  private readonly now: () => number;

  private readonly publicReadOriginSet: ReadonlySet<string>;

  private readonly publicReadFetch?: (request: Request) => Promise<Response>;

  private readonly activeCapabilities = new Map<string, IActiveCapabilityEntry>();

  constructor(options: ICapabilityBridgeOptions) {
    this.maxCapabilityLifetimeMs = Math.max(1_000, options.maxCapabilityLifetimeMs);
    this.now = options.now;
    this.publicReadOriginSet = new Set(options.publicReadOrigins);
    this.publicReadFetch = options.publicReadFetch;
    this.publicReadToken = randomToken(32);
  }

  /** Number of active per-request capability tokens (including open SSE streams). */
  get activeCount(): number {
    return this.activeCapabilities.size;
  }

  /** Registers an active capability token with a safety timeout ceiling and returns an idempotent release hook. */
  register(
    token: string,
    bindings: Record<string, unknown>,
    manifest: ICapabilityManifest,
  ): () => void {
    let released = false;
    const release = (): void => {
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

  /** Clears all active capability timers and tokens. */
  dispose(): void {
    for (const entry of this.activeCapabilities.values()) {
      clearTimeout(entry.timer);
    }
    this.activeCapabilities.clear();
  }

  /** Handles an incoming loopback `POST /__mosetta_vps_cap__` capability call from a user isolate. */
  async handleRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return capErrorResponse(405, new VpsRuntimeError('Method not allowed', { status: 405 }));
    }
    const token = request.headers.get(VPS_CAP_TOKEN_HEADER);
    if (!token) {
      return capErrorResponse(403, new VpsRuntimeError('Missing capability token', { status: 403 }));
    }

    const op = request.headers.get(VPS_CAP_OP_HEADER) ?? '';
    if (op === 'public-read' && token === this.publicReadToken && this.publicReadFetch) {
      return this.handlePublicRead(request, this.publicReadFetch);
    }

    const entry = this.activeCapabilities.get(token);
    if (!entry) {
      return capErrorResponse(403, new VpsRuntimeError('Invalid or expired capability token', { status: 403 }));
    }
    if (op === 'init') {
      return Response.json(entry.manifest, { headers: { 'cache-control': 'no-store' } });
    }

    const bindingName = request.headers.get(VPS_CAP_BINDING_HEADER) ?? '';
    const target = entry.bindings[bindingName];
    const kind = classifyCapability(bindingName, target);
    if (!kind || !target) {
      return capErrorResponse(403, new VpsRuntimeError(`Capability "${bindingName}" is not granted`, { status: 403 }));
    }

    return this.dispatchCapability({ kind, target, op, request });
  }

  private async dispatchCapability(input: {
    readonly kind: NonNullable<ReturnType<typeof classifyCapability>>;
    readonly target: unknown;
    readonly op: string;
    readonly request: Request;
  }): Promise<Response> {
    try {
      switch (input.kind) {
        case 'store':
          return await this.handleStore(input.target as IStoreCapability, input.op, input.request);
        case 'secrets':
          return await this.handleSecrets(input.target as ISecretsBinding, input.op, input.request);
        case 'database':
          return await this.handleDatabase(input.target as IDatabaseRpc, input.op, input.request);
        case 'fetch':
          return await this.handleFetch(input.target as ICallerFetch, input.op, input.request);
        default:
          return Errors.assertNever(input.kind, 'capability kind');
      }
    } catch (error) {
      return capErrorResponse(400, Errors.toError(error));
    }
  }

  private async handlePublicRead(
    request: Request,
    publicReadFetch: (req: Request) => Promise<Response>,
  ): Promise<Response> {
    const method = (request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) ?? 'GET').toUpperCase();
    const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) ?? '';
    if (method !== 'GET' && method !== 'HEAD') {
      return capErrorResponse(403, new VpsRuntimeError('Public read only allows GET or HEAD', { status: 403 }));
    }
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      // fallback: malformed public read URL returns 400 capability error
      return capErrorResponse(400, new VpsRuntimeError('Invalid public read URL', { status: 400 }));
    }
    if (!this.publicReadOriginSet.has(parsed.origin)) {
      return capErrorResponse(403, new VpsRuntimeError('Origin is not allowed for public read', { status: 403 }));
    }
    try {
      return await publicReadFetch(new Request(parsed.href, { method }));
    } catch (error) {
      return capErrorResponse(502, Errors.toError(error));
    }
  }

  private async handleStore(store: IStoreCapability, op: string, request: Request): Promise<Response> {
    const key = request.headers.get(VPS_CAP_KEY_HEADER) ?? '';
    if (op === 'get') return store.get(key);
    if (op === 'conditionalGet') {
      return store.conditionalGet(key, request.headers.get(VPS_CAP_ETAG_HEADER));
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
    if (op === 'delete') return store.delete(key);
    return capErrorResponse(400, new VpsRuntimeError(`Unknown store capability operation: ${op}`, { status: 400 }));
  }

  private async handleSecrets(secrets: ISecretsBinding, op: string, request: Request): Promise<Response> {
    if (op !== 'get') {
      return capErrorResponse(400, new VpsRuntimeError(`Unknown secrets capability operation: ${op}`, { status: 400 }));
    }
    const payload = await request.json() as { name?: unknown };
    if (typeof payload?.name !== 'string') {
      return capErrorResponse(400, new VpsRuntimeError('Secrets get requires a string name', { status: 400 }));
    }
    const value = await secrets.get(payload.name);
    return Response.json({ value }, { headers: { 'cache-control': 'no-store' } });
  }

  private async handleDatabase(db: IDatabaseRpc, op: string, request: Request): Promise<Response> {
    const raw = decodeRpcValue(await request.json()) as Record<string, unknown>;
    if (op === 'query') {
      if (typeof raw.sql !== 'string' || !Array.isArray(raw.params)) {
        return capErrorResponse(400, new VpsRuntimeError('Database query requires sql and params', { status: 400 }));
      }
      const result = await db.query(raw.sql, raw.params);
      return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
    }
    if (op === 'batch') {
      if (!Array.isArray(raw.statements)) {
        return capErrorResponse(400, new VpsRuntimeError('Database batch requires statements array', { status: 400 }));
      }
      const result = await db.batch(raw.statements as readonly IDatabaseStatement[]);
      return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
    }
    if (op === 'migrate') {
      if (!Array.isArray(raw.migrations)) {
        return capErrorResponse(400, new VpsRuntimeError('Database migrate requires migrations array', { status: 400 }));
      }
      const result = await db.migrate(raw.migrations as readonly IMigration[]);
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    }
    return capErrorResponse(400, new VpsRuntimeError(`Unknown database capability operation: ${op}`, { status: 400 }));
  }

  private async handleFetch(fetcher: ICallerFetch, op: string, request: Request): Promise<Response> {
    if (op !== 'fetch') {
      return capErrorResponse(400, new VpsRuntimeError(`Unknown fetch capability operation: ${op}`, { status: 400 }));
    }
    const method = request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) || 'GET';
    const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) || '';
    if (!targetUrl) {
      return capErrorResponse(400, new VpsRuntimeError('Fetch capability call missing target URL', { status: 400 }));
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
