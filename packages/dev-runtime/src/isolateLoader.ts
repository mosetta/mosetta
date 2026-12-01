// Layer 1 dev isolate loader invariant:
// Runs tile/action bundles in-RAM via `node:worker_threads` + `module.registerHooks` (zero temp files)
// while enforcing the exact Cloudflare Workers ∩ VPS intersection limits on every request:
// 128 MB old-gen heap, 50 ms active CPU (`eventLoopUtilization`), 30 s wall timeout, <= 50 subrequests,
// no runtime `WebAssembly.compile*`, `process.env` exposing only `NODE_ENV`, and strict import filtering
// blocking `cloudflare:*`, `deno:*`, and disallowed Node built-ins (`fs`, `net`, `vm`, bare specifiers).
import crypto from 'node:crypto';
import type { IWorkerCode, IWorkerLoader, IWorkerStub } from '@mosetta/server/types';
import { DevIsolateError } from './errors';
import type { IIntersectionLimits, IntersectionLimitError, TIntersectionLimitCode } from './errors';
import { awaitIsolateBoot, createIsolateWorkerThread, dispatchIsolateRequest } from './isolateBoot';
import { failIsolateInflight } from './isolateMessageHandler';
import { normalizeGlobalOutbound } from './isolateProtocol';
import type { IWarmIsolate } from './isolateProtocol';
import { resolveIntersectionLimits } from './limits';

export interface INodeWorkerLoaderOptions {
  readonly limits?: Partial<IIntersectionLimits>;
  readonly maxWarmIsolates?: number;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
}

const DEFAULT_MAX_WARM_ISOLATES = 32;

/**
 * Pure-JS in-RAM `IWorkerLoader` over `node:worker_threads` + `module.registerHooks` enforcing
 * strict Cloudflare Workers ∩ VPS (`supabase/edge-runtime`) intersection limits with zero temp
 * files on disk.
 */
export class NodeWorkerLoader implements IWorkerLoader {
  private readonly limits: IIntersectionLimits;

  private readonly maxWarmIsolates: number;

  private readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;

  private readonly warm = new Map<string, IWarmIsolate>();

  private readonly booting = new Map<string, Promise<IWarmIsolate>>();

  private readonly allIsolates = new Set<IWarmIsolate>();

  private nextRequestId = 1;

  private disposed = false;

  constructor(options: INodeWorkerLoaderOptions = {}) {
    this.limits = resolveIntersectionLimits(options.limits);
    this.maxWarmIsolates = Math.max(1, options.maxWarmIsolates ?? DEFAULT_MAX_WARM_ISOLATES);
    this.onLimitViolation = options.onLimitViolation;
  }

  /** Number of currently cached warm worker isolates. */
  get warmIsolateCount(): number {
    return this.warm.size;
  }

  /** Lists warm isolate keys in LRU order (oldest first). */
  warmIsolateKeys(): string[] {
    return [...this.warm.keys()];
  }

  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub {
    return this.createStub(name, factory, false);
  }

  load(code: IWorkerCode): IWorkerStub {
    return this.createStub(`once:${crypto.randomUUID()}`, () => code, true);
  }

  /** Terminates all warm and active worker threads. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const isolates = [...this.allIsolates];
    this.warm.clear();
    this.booting.clear();
    this.allIsolates.clear();

    const reason = new DevIsolateError('ISOLATE_DISPOSED', 'NodeWorkerLoader disposed');
    await Promise.all(isolates.map((isolate) => this.teardownIsolate(isolate, reason)));
  }

  private createStub(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): IWorkerStub {
    return {
      getEntrypoint: (_entryName?: string, options?: { readonly props: Record<string, unknown> }) => ({
        fetch: async (origReq: Request): Promise<Response> => {
          if (this.disposed) {
            throw new DevIsolateError('ISOLATE_DISPOSED', 'NodeWorkerLoader has been disposed');
          }
          if (origReq.signal?.aborted) {
            const reason: unknown = origReq.signal.reason;
            throw reason instanceof Error ? reason : new DOMException('The operation was aborted.', 'AbortError');
          }
          const bindingsRaw = options?.props?.bindings;
          const bindings = bindingsRaw && typeof bindingsRaw === 'object' && !Array.isArray(bindingsRaw)
            ? bindingsRaw as Record<string, unknown>
            : {};
          const hasBody = origReq.method !== 'GET' && origReq.method !== 'HEAD' && origReq.body !== null;
          const bodyBytes = hasBody ? new Uint8Array(await origReq.arrayBuffer()) : null;
          const isolate = await this.getOrCreateIsolate(name, factory, ephemeral);
          return dispatchIsolateRequest(isolate, {
            id: this.nextRequestId++,
            origReq,
            bodyBytes,
            bindings,
            maxWallMs: this.limits.maxWallMs,
            notifyViolation: (err, key) => this.notifyViolation(err, key),
            teardownIsolate: (target, reason) => this.teardownIsolate(target, reason),
          });
        },
      }),
    };
  }

  private async getOrCreateIsolate(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    if (!ephemeral) {
      const existing = this.warm.get(name);
      if (existing && !existing.dead) {
        this.warm.delete(name);
        this.warm.set(name, existing);
        return existing;
      }
      if (existing?.dead) this.warm.delete(name);
      const inFlight = this.booting.get(name);
      if (inFlight) return inFlight;
    }

    const bootPromise = this.spawnIsolate(name, factory, ephemeral);
    if (!ephemeral) this.booting.set(name, bootPromise);

    try {
      const isolate = await bootPromise;
      if (!ephemeral && !this.disposed && !isolate.dead) {
        this.warm.set(name, isolate);
        this.evictOverflow();
      }
      return isolate;
    } finally {
      if (!ephemeral && this.booting.get(name) === bootPromise) {
        this.booting.delete(name);
      }
    }
  }

  private evictOverflow(): void {
    while (this.warm.size > this.maxWarmIsolates) {
      const oldestKey = this.warm.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.warm.get(oldestKey);
      this.warm.delete(oldestKey);
      if (evicted) {
        evicted.evicted = true;
        if (evicted.pending.size === 0) void this.teardownIsolate(evicted);
      }
    }
  }

  private async spawnIsolate(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    const code = await factory();
    const globalOutbound = normalizeGlobalOutbound(code.globalOutbound);
    const worker = createIsolateWorkerThread(code, this.limits, globalOutbound !== null);

    const isolate: IWarmIsolate = {
      key: name,
      worker,
      globalOutbound,
      ephemeral,
      pending: new Map(),
      capStreamReaders: new Map(),
      dead: false,
      evicted: false,
    };
    this.allIsolates.add(isolate);
    await awaitIsolateBoot(isolate, name, {
      limits: this.limits,
      notifyViolation: (err, key) => this.notifyViolation(err, key),
      markDead: (target, reason) => this.markDead(target, reason),
      teardownIsolate: (target, reason) => this.teardownIsolate(target, reason),
    });
    return isolate;
  }

  private notifyViolation(error: IntersectionLimitError, isolateName: string): IntersectionLimitError {
    this.onLimitViolation?.(error, isolateName);
    return error;
  }

  private markDead(isolate: IWarmIsolate, reason: Error): void {
    if (isolate.dead) return;
    isolate.dead = true;
    if (this.warm.get(isolate.key) === isolate) this.warm.delete(isolate.key);
    this.allIsolates.delete(isolate);
    failIsolateInflight(isolate, reason);
  }

  private async teardownIsolate(isolate: IWarmIsolate, reason?: Error): Promise<void> {
    this.markDead(isolate, reason ?? new DevIsolateError('ISOLATE_TERMINATED', 'Isolate terminated'));
    await isolate.worker.terminate().catch(() => undefined);
  }
}

export type { IIntersectionLimits, TIntersectionLimitCode };
