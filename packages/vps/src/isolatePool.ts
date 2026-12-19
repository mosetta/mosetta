import { EGRESS_HOST } from './publicFetch';
import { Errors } from '@mosetta/core';
import type { IWorkerCode } from '@mosetta/server/types';
import type { IEdgeRuntimeHost, IWarmIsolate } from './edgeRuntimeTypes';
import type { IsolateMaterializer } from './isolateMaterializer';
import { hashName } from './vpsEncoding';

export interface IWarmIsolatePoolOptions {
  readonly host: IEdgeRuntimeHost;
  readonly capHost?: string;
  readonly capPort: number;
  readonly materializer: IsolateMaterializer;
  readonly isolatesDir: string;
  readonly maxWarmIsolates: number;
  readonly memoryLimitMb: number;
  readonly workerTimeoutMs: number;
  readonly now?: () => number;
}

const TRUSTED_CODE_PUBLISH_TIMEOUT_MS = 300_000;
const TRUSTED_ASSISTANT_TIMEOUT_MS = 600_000;
const TRUSTED_CPU_SOFT_LIMIT_MS = 15_000;
const TRUSTED_CPU_HARD_LIMIT_MS = 30_000;
const TRUSTED_CODE_PUBLISH_ISOLATE_RE = /^(?:(?:iso:\|.+:)?sa:@mosetta\/api@[^/+:]+\/code\/server(?:\+|$)|(?:sys:|prj::sa:)@mosetta\/api@[^/+:]+:[A-Za-z0-9_-]+$)/;
const TRUSTED_ASSISTANT_ISOLATE_RE = /^(?:(?:iso:[^|]*\|.+:)?sa:@mosetta\/assistant@[^/+:]+\/assistant\/server(?:\+|$)|(?:sys:|prj:[^:]*:sa:)@mosetta\/assistant@[^/+:]+:[A-Za-z0-9_-]+$)/;
const WARM_REFRESH_MARGIN_MS = 5_000;

export interface IIsolateExecutionLimits {
  readonly workerTimeoutMs: number;
  readonly cpuTimeSoftLimitMs?: number;
  readonly cpuTimeHardLimitMs?: number;
}

/** Trusted system code-publish and assistant isolates receive extended wall-clock and CPU budgets. */
export function isolateLimitsFor(name: string, defaultTimeoutMs: number): IIsolateExecutionLimits {
  if (TRUSTED_CODE_PUBLISH_ISOLATE_RE.test(name)) {
    return {
      workerTimeoutMs: Math.max(defaultTimeoutMs, TRUSTED_CODE_PUBLISH_TIMEOUT_MS),
      cpuTimeSoftLimitMs: TRUSTED_CPU_SOFT_LIMIT_MS,
      cpuTimeHardLimitMs: TRUSTED_CPU_HARD_LIMIT_MS,
    };
  }
  if (TRUSTED_ASSISTANT_ISOLATE_RE.test(name)) {
    return {
      workerTimeoutMs: Math.max(defaultTimeoutMs, TRUSTED_ASSISTANT_TIMEOUT_MS),
      cpuTimeSoftLimitMs: TRUSTED_CPU_SOFT_LIMIT_MS,
      cpuTimeHardLimitMs: TRUSTED_CPU_HARD_LIMIT_MS,
    };
  }
  return { workerTimeoutMs: defaultTimeoutMs };
}

/** Long-lived SSE turns of the trusted assistant run in a dedicated ephemeral isolate so each turn gets a clean budget. */
export function shouldIsolateStream(name: string, request: Request): boolean {
  if (!TRUSTED_ASSISTANT_ISOLATE_RE.test(name)) return false;
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/event-stream');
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

  private readonly now: () => number;

  private readonly warm = new Map<string, IWarmIsolate>();

  private readonly inflight = new Map<string, Promise<IWarmIsolate>>();

  constructor(options: IWarmIsolatePoolOptions) {
    this.host = options.host;
    this.allowedHost = (options.capHost ?? EGRESS_HOST) + ':' + options.capPort;
    this.materializer = options.materializer;
    this.isolatesDir = options.isolatesDir;
    this.maxWarmIsolates = options.maxWarmIsolates;
    this.memoryLimitMb = options.memoryLimitMb;
    this.workerTimeoutMs = options.workerTimeoutMs;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.warm.size;
  }

  has(name: string): boolean {
    const existing = this.warm.get(name);
    return existing !== undefined && !this.isNearExpiry(name, existing);
  }

  delete(name: string): void {
    this.warm.delete(name);
  }

  keys(): string[] {
    return [...this.warm.keys()];
  }

  private isNearExpiry(name: string, isolate: IWarmIsolate): boolean {
    if (isolate.createdAt === undefined) return false;
    const budget = isolateLimitsFor(name, this.workerTimeoutMs).workerTimeoutMs;
    // Supabase edge-runtime v1.79.5, strategy_per_worker.rs: retirement starts on
    // the first half-duration tick. The second half is for draining existing requests.
    const retireAt = Math.max(1, Math.floor(budget / 2));
    const margin = Math.min(WARM_REFRESH_MARGIN_MS, Math.floor(retireAt / 5));
    return this.now() - isolate.createdAt >= retireAt - margin;
  }

  async getOrCreate(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    if (ephemeral) {
      return this.spawn(name, factory, true);
    }
    const existing = this.warm.get(name);
    if (existing) {
      if (!this.isNearExpiry(name, existing)) {
        this.warm.delete(name);
        this.warm.set(name, existing);
        return existing;
      }
      // Proactively recycle warm isolates approaching their wall-clock lifetime before supervisor retirement.
      return this.respawn(existing, name, factory);
    }
    const pending = this.inflight.get(name);
    if (pending) return pending;

    const creating = this.spawn(name, factory, false).finally(() => {
      if (this.inflight.get(name) === creating) this.inflight.delete(name);
    });
    this.inflight.set(name, creating);
    return creating;
  }

  private async spawn(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    const code = await factory();
    const baseHash = await hashName(name);
    const dir = ephemeral
      ? `${this.isolatesDir}/${baseHash}-${crypto.randomUUID()}`
      : `${this.isolatesDir}/${baseHash}`;
    const importMapPath = await this.materializer.materialize(dir, code);
    const createdAt = this.now();
    const worker = await this.host.createUserWorker({
      servicePath: dir,
      allowRemoteModules: false,
      // Explicitly pass an empty isolated env table alongside `allow_env: []` so host env vars are
      // never exposed while `process.env.*` reads return `undefined` instead of crashing in
      // supabase/edge-runtime's `ext:deno_node/_process/process.ts` (`Deno.errors.NotCapable` is undefined).
      envVars: [],
      permissions: { allow_net: [this.allowedHost], allow_env: [] },
      memoryLimitMb: this.memoryLimitMb,
      ...isolateLimitsFor(name, this.workerTimeoutMs),
      noModuleCache: ephemeral,
      forceCreate: ephemeral,
      ...(importMapPath ? { importMapPath } : {}),
    });

    const entry: IWarmIsolate = { key: name, dir, importMapPath, worker, createdAt };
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
    const current = this.warm.get(name);
    if (current && current !== previous && !this.isNearExpiry(name, current)) {
      return current;
    }
    const pending = this.inflight.get(name);
    if (pending) return pending;

    const respawning = (async (): Promise<IWarmIsolate> => {
      try {
        const createdAt = this.now();
        const worker = await this.host.createUserWorker({
          servicePath: previous.dir,
          allowRemoteModules: false,
          envVars: [],
          permissions: { allow_net: [this.allowedHost], allow_env: [] },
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
          createdAt,
        };
        this.warm.set(name, respawned);
        return respawned;
      } catch {
        // fallback: re-materialize isolate directory if quick respawn fails
        return this.spawn(name, factory, false);
      }
    })().finally(() => {
      if (this.inflight.get(name) === respawning) this.inflight.delete(name);
    });
    this.inflight.set(name, respawning);
    return respawning;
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
