import { DEFAULT_EGRESS_PORT } from './publicFetch';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IWorkerCode, IWorkerLoader, IWorkerStub } from '@mosetta/server/types';
import { CapabilityBridge } from './capabilityBridge';
import {
  VPS_CAPABILITY_PATH,
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_META_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
  buildCapabilityManifest,
  denoEdgeRuntimeHost,
  extractSiteKey,
  isStaleWorkerError,
  isSupervisorKillError,
} from './edgeRuntimeTypes';
import type {
  IEdgeRuntimeCreateOptions,
  IEdgeRuntimeHost,
  IEdgeRuntimeLoaderOptions,
  IEdgeRuntimeWorker,
  IWarmIsolate,
} from './edgeRuntimeTypes';
import { isBlockedInternalUrl } from './internalUrlGuard';
import { IsolateCircuitBreaker } from './isolateCircuitBreaker';
import { IsolateMaterializer } from './isolateMaterializer';
import { shouldIsolateStream } from './isolatePolicy';
import { WarmIsolatePool, normalizePublicOrigins, wrapStreamingResponse } from './isolatePool';
import { randomToken, toBase64Url } from './vpsEncoding';

export {
  VPS_CAPABILITY_PATH,
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_META_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
  denoEdgeRuntimeHost,
  isBlockedInternalUrl,
};
export type { IEdgeRuntimeCreateOptions, IEdgeRuntimeHost, IEdgeRuntimeLoaderOptions, IEdgeRuntimeWorker };

const rootRequestStorage = new AsyncLocalStorage<Request>();

/** Preserves the original edge-runtime incoming Request (with its native supabaseTag) across cloned/in-process Requests. */
export function runWithRootRequest<T>(request: Request, fn: () => T): T {
  return rootRequestStorage.run(request, fn);
}

const DEFAULT_ISOLATES_DIR = '/var/lib/mosetta/isolates';
const DEFAULT_MAX_WARM = 64;
const DEFAULT_MEMORY_LIMIT_MB = 128;
const DEFAULT_WORKER_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CAP_LIFETIME_MS = 600_000;
const DEFAULT_CIRCUIT_THRESHOLD = 2;
const DEFAULT_CIRCUIT_WINDOW_MS = 60_000;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_META_HEADER_BYTES = 16_384;

interface IInvokeStubInput {
  readonly name: string;
  readonly siteKey: string;
  readonly factory: () => IWorkerCode | Promise<IWorkerCode>;
  readonly ephemeral: boolean;
  readonly origReq: Request;
  readonly props?: Record<string, unknown>;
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
  private readonly breaker: IsolateCircuitBreaker;

  private readonly bridge: CapabilityBridge;

  private readonly pool: WarmIsolatePool;

  constructor(
    private readonly host: IEdgeRuntimeHost = denoEdgeRuntimeHost(),
    options: IEdgeRuntimeLoaderOptions = {},
  ) {
    const now = options.now ?? Date.now;
    const publicReadOrigins = normalizePublicOrigins(options.publicReadOrigins);
    this.breaker = new IsolateCircuitBreaker({
      threshold: options.circuitThreshold ?? DEFAULT_CIRCUIT_THRESHOLD,
      windowMs: options.circuitWindowMs ?? DEFAULT_CIRCUIT_WINDOW_MS,
      cooldownMs: options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS,
      now,
    });
    this.bridge = new CapabilityBridge({
      maxCapabilityLifetimeMs: options.maxCapabilityLifetimeMs ?? DEFAULT_MAX_CAP_LIFETIME_MS,
      now,
      publicReadOrigins,
      publicReadFetch: options.publicReadFetch,
    });
    const materializer = new IsolateMaterializer({
      host: this.host,
      capHost: options.capHost,
      capPort: options.capPort ?? DEFAULT_EGRESS_PORT,
      publicReadOrigins,
      publicReadToken: this.bridge.publicReadToken,
    });
    this.pool = new WarmIsolatePool({
      capHost: options.capHost,
      capPort: options.capPort ?? DEFAULT_EGRESS_PORT,
      host: this.host,
      materializer,
      isolatesDir: (options.isolatesDir ?? DEFAULT_ISOLATES_DIR).replace(/\/+$/, ''),
      maxWarmIsolates: Math.max(1, options.maxWarmIsolates ?? DEFAULT_MAX_WARM),
      memoryLimitMb: options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
      workerTimeoutMs: options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS,
      now,
    });
  }

  /** Number of currently cached warm isolates. */
  get warmIsolateCount(): number {
    return this.pool.size;
  }

  /** Number of active per-request capability tokens (including open SSE streams). */
  get activeCapabilityCount(): number {
    return this.bridge.activeCount;
  }

  /** Lists warm isolate keys in LRU order (oldest first). */
  warmIsolateKeys(): string[] {
    return this.pool.keys();
  }

  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub {
    return this.createStub(name, factory, false);
  }

  load(code: IWorkerCode): IWorkerStub {
    return this.createStub(`once:${crypto.randomUUID()}`, () => code, true);
  }

  /** Handles internal loopback capability invocations (`POST /__mosetta_vps_cap__`) from user workers. */
  handleCapabilityRequest(request: Request): Promise<Response> {
    return this.bridge.handleRequest(request);
  }

  /** Releases all active capability timers (useful for graceful shutdown and test teardown). */
  dispose(): void {
    this.bridge.dispose();
  }

  private createStub(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): IWorkerStub {
    const siteKey = extractSiteKey(name);
    return {
      getEntrypoint: (_entryName?: string, options?: { readonly props: Record<string, unknown> }) => ({
        fetch: (origReq: Request): Promise<Response> => this.invokeStub({
          name,
          siteKey,
          factory,
          ephemeral: ephemeral || shouldIsolateStream(name, origReq),
          origReq,
          props: options?.props,
        }),
      }),
    };
  }

  private async invokeStub(input: IInvokeStubInput): Promise<Response> {
    const circuitBlocked = this.breaker.check(input.siteKey);
    if (circuitBlocked) return circuitBlocked;

    const bindingsRaw = input.props?.bindings;
    const bindings = bindingsRaw && typeof bindingsRaw === 'object' && !Array.isArray(bindingsRaw)
      ? bindingsRaw as Record<string, unknown>
      : {};

    const wasWarm = !input.ephemeral && this.pool.has(input.name);
    const isolate = await this.pool.getOrCreate(input.name, input.factory, input.ephemeral);
    const token = randomToken(32);
    const manifest = buildCapabilityManifest(bindings);
    const release = this.bridge.register(token, bindings, manifest);
    const innerHeaders = this.buildInnerHeaders(input.origReq.headers, token, manifest);
    const buildInnerReq = await this.prepareInnerRequestFactory(input.origReq, innerHeaders, wasWarm);

    const { response, finalIsolate } = await this.executeWithRespawn(input, {
      isolate,
      wasWarm,
      release,
      buildInnerReq,
    });

    if (response.status === 546) this.breaker.recordKill(input.siteKey);

    const finish = (): void => {
      release();
      if (input.ephemeral) void this.pool.removeDir(finalIsolate.dir);
    };
    return wrapStreamingResponse(response, finish);
  }

  private buildInnerHeaders(source: Headers, token: string, manifest: ReturnType<typeof buildCapabilityManifest>): Headers {
    const headers = new Headers(source);
    // Never negotiate compression on the internal main->user worker hop; external compression is handled by outer Deno/Caddy.
    headers.set('accept-encoding', 'identity');
    headers.set(VPS_CAP_TOKEN_HEADER, token);
    const metaBytes = new TextEncoder().encode(JSON.stringify(manifest));
    if (metaBytes.byteLength <= MAX_META_HEADER_BYTES) {
      headers.set(VPS_CAP_META_HEADER, toBase64Url(metaBytes));
    } else {
      headers.delete(VPS_CAP_META_HEADER);
    }
    return headers;
  }

  private async prepareInnerRequestFactory(
    origReq: Request,
    headers: Headers,
    wasWarm: boolean,
  ): Promise<() => Request> {
    const hasBody = origReq.method !== 'GET' && origReq.method !== 'HEAD';
    const bufferedBody = hasBody && wasWarm && origReq.body
      ? new Uint8Array(await origReq.arrayBuffer())
      : undefined;
    return () => {
      const innerReq = new Request(origReq.url, {
        method: origReq.method,
        headers: new Headers(headers),
        ...(hasBody ? { body: bufferedBody ?? origReq.body, duplex: 'half' as const } : {}),
      });
      const tagSource = rootRequestStorage.getStore() ?? origReq;
      this.host.applySupabaseTag(tagSource, innerReq);
      return innerReq;
    };
  }

  private async executeWithRespawn(
    input: IInvokeStubInput,
    run: {
      readonly isolate: IWarmIsolate;
      readonly wasWarm: boolean;
      readonly release: () => void;
      readonly buildInnerReq: () => Request;
    },
  ): Promise<{ readonly response: Response; readonly finalIsolate: IWarmIsolate }> {
    try {
      const response = await run.isolate.worker.fetch(run.buildInnerReq());
      return { response, finalIsolate: run.isolate };
    } catch (error) {
      const canReplay = run.wasWarm || input.origReq.method === 'GET' || input.origReq.method === 'HEAD';
      if (!input.ephemeral && canReplay && isStaleWorkerError(error)) return this.retryAfterRespawn(input, run);
      if (!input.ephemeral && (isStaleWorkerError(error) || isSupervisorKillError(error))) this.pool.delete(input.name);
      run.release();
      if (isSupervisorKillError(error)) this.breaker.recordKill(input.siteKey);
      if (input.ephemeral) await this.pool.removeDir(run.isolate.dir);
      throw error;
    }
  }

  private async retryAfterRespawn(
    input: IInvokeStubInput,
    run: { readonly isolate: IWarmIsolate; readonly release: () => void; readonly buildInnerReq: () => Request },
  ): Promise<{ readonly response: Response; readonly finalIsolate: IWarmIsolate }> {
    this.pool.delete(input.name);
    try {
      const respawned = await this.pool.respawn(run.isolate, input.name, input.factory);
      const response = await respawned.worker.fetch(run.buildInnerReq());
      return { response, finalIsolate: respawned };
    } catch (retryError) {
      this.pool.delete(input.name);
      run.release();
      if (isSupervisorKillError(retryError)) this.breaker.recordKill(input.siteKey);
      throw retryError;
    }
  }
}
