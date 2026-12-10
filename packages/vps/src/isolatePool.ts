import { EGRESS_HOST } from './publicFetch';
import { Errors } from '@mosetta/core';
import type { IWorkerCode } from '@mosetta/server/types';
import type { IEdgeRuntimeHost, IWarmIsolate } from './edgeRuntimeTypes';
import type { IsolateMaterializer } from './isolateMaterializer';
import { hashName } from './vpsEncoding';

export interface IWarmIsolatePoolOptions {
  readonly host: IEdgeRuntimeHost;
  readonly capPort: number;
  readonly materializer: IsolateMaterializer;
  readonly isolatesDir: string;
  readonly maxWarmIsolates: number;
  readonly memoryLimitMb: number;
  readonly workerTimeoutMs: number;
}

const TRUSTED_CODE_PUBLISH_TIMEOUT_MS = 300_000;
const TRUSTED_CODE_PUBLISH_CPU_SOFT_LIMIT_MS = 15_000;
const TRUSTED_CODE_PUBLISH_CPU_HARD_LIMIT_MS = 30_000;
const TRUSTED_CODE_PUBLISH_ISOLATE_RE = /^(?:iso:\|.+:)?sa:@mosetta\/api@[^/+:]+\/code\/server(?:\+|$)/;

export interface IIsolateExecutionLimits {
  readonly workerTimeoutMs: number;
  readonly cpuTimeSoftLimitMs?: number;
  readonly cpuTimeHardLimitMs?: number;
}

/** Only the trusted system code-publish isolate receives an extended wall-clock and CPU budget for large multi-file palette uploads over cross-node VPS links. */
export function isolateLimitsFor(name: string, defaultTimeoutMs: number): IIsolateExecutionLimits {
  if (!TRUSTED_CODE_PUBLISH_ISOLATE_RE.test(name)) {
    return { workerTimeoutMs: defaultTimeoutMs };
  }
  return {
    workerTimeoutMs: Math.max(defaultTimeoutMs, TRUSTED_CODE_PUBLISH_TIMEOUT_MS),
    cpuTimeSoftLimitMs: TRUSTED_CODE_PUBLISH_CPU_SOFT_LIMIT_MS,
    cpuTimeHardLimitMs: TRUSTED_CODE_PUBLISH_CPU_HARD_LIMIT_MS,
  };
}

/** Only the trusted system code-publish isolate receives an extended wall-clock budget for multi-MB palette uploads over cross-node VPS links. */
export function isolateTimeoutFor(name: string, defaultTimeoutMs: number): number {
  return isolateLimitsFor(name, defaultTimeoutMs).workerTimeoutMs;
}

/** Wraps a streaming response body so `finish()` fires only once the stream closes, errors, or cancels. */
export function wrapStreamingResponse(response: Response, finish: () => void): Response {
  if (!response.body) {
    finish();
    return response;
  }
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
        controller.error(Errors.toError(error));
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
}

/** Deduplicates and validates configured public read origins. */
export function normalizePublicOrigins(rawOrigins: readonly string[] | undefined): readonly string[] {
  const normalized: string[] = [];
  for (const raw of rawOrigins ?? []) {
    try {
      const origin = new URL(raw).origin;
      if (!normalized.includes(origin)) normalized.push(origin);
    } catch {
      // fallback: ignore malformed public read origin entries
    }
  }
  return normalized;
}

/**
 * LRU pool of materialized `supabase/edge-runtime` user worker isolates, with
 * transparent respawn on stale-worker eviction and directory cleanup.
 */
export class WarmIsolatePool {
  private readonly host: IEdgeRuntimeHost;

  private readonly materializer: IsolateMaterializer;

  private readonly isolatesDir: string;

  private readonly allowedHost: string;

  private readonly maxWarmIsolates: number;

  private readonly memoryLimitMb: number;

  private readonly workerTimeoutMs: number;

  private readonly warm = new Map<string, IWarmIsolate>();

  constructor(options: IWarmIsolatePoolOptions) {
    this.host = options.host;
    this.allowedHost = EGRESS_HOST + ':' + options.capPort;
    this.materializer = options.materializer;
    this.isolatesDir = options.isolatesDir;
    this.maxWarmIsolates = options.maxWarmIsolates;
    this.memoryLimitMb = options.memoryLimitMb;
    this.workerTimeoutMs = options.workerTimeoutMs;
  }

  get size(): number {
    return this.warm.size;
  }

  has(name: string): boolean {
    return this.warm.has(name);
  }

  delete(name: string): void {
    this.warm.delete(name);
  }

  keys(): string[] {
    return [...this.warm.keys()];
  }

  async getOrCreate(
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
    const dir = `${this.isolatesDir}/${await hashName(name)}`;
    const importMapPath = await this.materializer.materialize(dir, code);
    const worker = await this.host.createUserWorker({
      servicePath: dir,
      allowRemoteModules: false,
      permissions: { allow_net: [this.allowedHost] },
      memoryLimitMb: this.memoryLimitMb,
      ...isolateLimitsFor(name, this.workerTimeoutMs),
      noModuleCache: ephemeral,
      forceCreate: ephemeral,
      ...(importMapPath ? { importMapPath } : {}),
    });

    const entry: IWarmIsolate = { key: name, dir, importMapPath, worker };
    if (!ephemeral) {
      this.warm.set(name, entry);
      this.evictExcess();
    }
    return entry;
  }

  async respawn(
    previous: IWarmIsolate,
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
  ): Promise<IWarmIsolate> {
    try {
      const worker = await this.host.createUserWorker({
        servicePath: previous.dir,
        allowRemoteModules: false,
        permissions: { allow_net: [this.allowedHost] },
        memoryLimitMb: this.memoryLimitMb,
        ...isolateLimitsFor(name, this.workerTimeoutMs),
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
      // fallback: re-materialize isolate directory if quick respawn fails
      return this.getOrCreate(name, factory, false);
    }
  }

  removeDir(dir: string): Promise<void> {
    return this.host.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private evictExcess(): void {
    while (this.warm.size > this.maxWarmIsolates) {
      const oldestKey = this.warm.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.warm.get(oldestKey);
      this.warm.delete(oldestKey);
      if (evicted) {
        void this.removeDir(evicted.dir);
      }
    }
  }
}
