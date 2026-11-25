import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IWorkerCode, IWorkerLoader, IWorkerStub, IWasmModule, TWorkerModule } from '@mosetta/server/types';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import {
  IntersectionLimitError,
  isIntersectionLimitCode,
  parseLimitErrorMessage,
  resolveIntersectionLimits,
} from './limits';
import type { IIntersectionLimits, TIntersectionLimitCode } from './limits';
import { renderIsolateWorkerSource } from './isolateWorkerSource';

export interface INodeWorkerLoaderOptions {
  readonly limits?: Partial<IIntersectionLimits>;
  readonly maxWarmIsolates?: number;
  readonly isolatesDir?: string;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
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

interface ISecretsBinding {
  get(name: string): Promise<string | null>;
}

interface IPendingRequest {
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

interface IWarmIsolate {
  readonly key: string;
  readonly dir: string;
  readonly worker: Worker;
  readonly globalOutbound: ICallerFetch | null;
  readonly ephemeral: boolean;
  readonly pending: Map<number, IPendingRequest>;
  readonly capStreamReaders: Map<number, ReadableStreamDefaultReader<Uint8Array>>;
  dead: boolean;
  evicted: boolean;
}

interface IWorkerReadyMsg {
  readonly type: 'ready';
}

interface IWorkerBootErrMsg {
  readonly type: 'boot-err';
  readonly limitCode?: string;
  readonly name?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface IWorkerResHeadMsg {
  readonly type: 'res-head';
  readonly id: number;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly hasBody: boolean;
  readonly cpuMs: number;
  readonly subrequests: number;
}

interface IWorkerResChunkMsg {
  readonly type: 'res-chunk';
  readonly id: number;
  readonly chunk: Uint8Array;
}

interface IWorkerResEndMsg {
  readonly type: 'res-end';
  readonly id: number;
}

interface IWorkerResErrMsg {
  readonly type: 'res-err';
  readonly id: number;
  readonly limitCode?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface IWorkerReqErrMsg {
  readonly type: 'req-err';
  readonly id: number;
  readonly limitCode?: string;
  readonly name?: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface IWorkerCapReqMsg {
  readonly type: 'cap-req';
  readonly capId: number;
  readonly reqId: number | null;
  readonly binding: string;
  readonly kind: TCapabilityKind;
  readonly op: string;
  readonly args: Record<string, unknown>;
}

interface IWorkerCapCancelMsg {
  readonly type: 'cap-cancel';
  readonly capId: number;
}

type TWorkerMessage
  = | IWorkerReadyMsg
    | IWorkerBootErrMsg
    | IWorkerResHeadMsg
    | IWorkerResChunkMsg
    | IWorkerResEndMsg
    | IWorkerResErrMsg
    | IWorkerReqErrMsg
    | IWorkerCapReqMsg
    | IWorkerCapCancelMsg;

const DEFAULT_MAX_WARM_ISOLATES = 32;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const FETCH_CAPABILITY_NAMES = new Set([
  'CALLER_OUTBOUND',
  'PERSONAL_MEMORY',
  'PLATFORM',
  'CODE_IO',
]);

const WORKER_SOURCE = renderIsolateWorkerSource();

function isWasmModule(mod: TWorkerModule): mod is IWasmModule {
  return typeof mod === 'object' && mod !== null && 'wasm' in mod && mod.wasm instanceof ArrayBuffer;
}

function validateModuleFilename(name: string): string {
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
    } else if (value !== undefined && typeof value !== 'function') {
      data[name] = value;
    }
  }
  return { caps, data };
}

function normalizeGlobalOutbound(outbound: unknown): ICallerFetch | null {
  if (!outbound) return null;
  if (typeof outbound === 'object' && 'fetch' in outbound && typeof (outbound as { fetch?: unknown }).fetch === 'function') {
    return outbound as ICallerFetch;
  }
  if (typeof outbound === 'function') {
    const fn = outbound as (request: Request) => Promise<Response>;
    return { fetch: (request: Request) => fn(request) };
  }
  return null;
}

function sanitizeStaticEnv(env: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!env || typeof env !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && typeof value !== 'function') {
      out[key] = value;
    }
  }
  return out;
}

function hashName(name: string): string {
  return crypto.createHash('sha256').update(name).digest('hex').slice(0, 24);
}

function isOutOfMemoryWorkerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'ERR_WORKER_OUT_OF_MEMORY') return true;
  const message = error instanceof Error ? error.message : '';
  return /out of memory|reaching memory limit|heap limit/i.test(message);
}

function toLimitOrError(
  limitCode: string | undefined,
  message: string,
  name?: string,
  details?: Readonly<Record<string, unknown>>,
): Error {
  if (isIntersectionLimitCode(limitCode)) {
    return new IntersectionLimitError(limitCode, message, details);
  }
  const parsed = parseLimitErrorMessage(message);
  if (parsed) {
    return new IntersectionLimitError(parsed.code, parsed.message, details);
  }
  const err = new Error(message);
  if (name) err.name = name;
  return err;
}

async function serializeResponseForCap(response: Response): Promise<{
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array | null;
}> {
  const headers: [string, string][] = [...response.headers.entries()];
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body: null,
    };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    statusText: response.statusText,
    headers,
    body: bytes,
  };
}

/**
 * Pure-JS `IWorkerLoader` over `node:worker_threads` + `module.registerHooks` enforcing strict
 * Cloudflare Workers ∩ VPS (`supabase/edge-runtime`) intersection limits.
 */
export class NodeWorkerLoader implements IWorkerLoader {
  private readonly limits: IIntersectionLimits;

  private readonly maxWarmIsolates: number;

  private readonly explicitIsolatesDir: string | null;

  private readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;

  private readonly warm = new Map<string, IWarmIsolate>();

  private readonly booting = new Map<string, Promise<IWarmIsolate>>();

  private readonly allIsolates = new Set<IWarmIsolate>();

  private readonly createdDirs = new Set<string>();

  private resolvedIsolatesDir: string | null = null;

  private isolatesDirPromise: Promise<string> | null = null;

  private nextRequestId = 1;

  private nextSpawnSeq = 1;

  private disposed = false;

  constructor(options: INodeWorkerLoaderOptions = {}) {
    this.limits = resolveIntersectionLimits(options.limits);
    this.maxWarmIsolates = Math.max(1, options.maxWarmIsolates ?? DEFAULT_MAX_WARM_ISOLATES);
    this.explicitIsolatesDir = options.isolatesDir ? path.resolve(options.isolatesDir) : null;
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
    const ephemeralName = `once:${crypto.randomUUID()}`;
    return this.createStub(ephemeralName, () => code, true);
  }

  /** Terminates all warm and active worker threads and deletes materialized isolate directories. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const isolates = [...this.allIsolates];
    this.warm.clear();
    this.booting.clear();
    this.allIsolates.clear();

    await Promise.all(
      isolates.map((isolate) => this.teardownIsolate(isolate, new Error('NodeWorkerLoader disposed'))),
    );

    if (!this.explicitIsolatesDir && this.resolvedIsolatesDir) {
      await fs.rm(this.resolvedIsolatesDir, { recursive: true, force: true }).catch(() => undefined);
      this.resolvedIsolatesDir = null;
      this.isolatesDirPromise = null;
    } else {
      await Promise.all(
        [...this.createdDirs].map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
      );
    }
    this.createdDirs.clear();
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
            throw new Error('NodeWorkerLoader has been disposed');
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
          return this.dispatchRequest(isolate, origReq, bodyBytes, bindings);
        },
      }),
    };
  }

  private async ensureIsolatesDir(): Promise<string> {
    if (this.resolvedIsolatesDir) return this.resolvedIsolatesDir;
    if (!this.isolatesDirPromise) {
      this.isolatesDirPromise = (async () => {
        const root = this.explicitIsolatesDir
          ?? await fs.mkdtemp(path.join(os.tmpdir(), 'mosetta-dev-isolates-'));
        await fs.mkdir(root, { recursive: true });
        // Ensure every `.js` file inside isolate subdirectories is treated strictly as ESM.
        await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}\n', 'utf8');
        this.resolvedIsolatesDir = root;
        return root;
      })();
    }
    return this.isolatesDirPromise;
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
      if (existing && existing.dead) {
        this.warm.delete(name);
      }

      const inFlight = this.booting.get(name);
      if (inFlight) {
        return inFlight;
      }
    }

    const bootPromise = this.spawnIsolate(name, factory, ephemeral);
    if (!ephemeral) {
      this.booting.set(name, bootPromise);
    }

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
        if (evicted.pending.size === 0) {
          void this.teardownIsolate(evicted);
        }
      }
    }
  }

  private async materializeIsolate(dir: string, code: IWorkerCode): Promise<{
    readonly mainModule: string;
    readonly declaredWasmFiles: readonly string[];
  }> {
    await fs.mkdir(dir, { recursive: true });
    this.createdDirs.add(dir);

    const mainModule = validateModuleFilename(code.mainModule || 'index.js');
    const declaredWasmFiles: string[] = [];

    for (const [rawName, mod] of Object.entries(code.modules)) {
      const safeName = validateModuleFilename(rawName);
      const targetPath = path.join(dir, safeName);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      if (isWasmModule(mod)) {
        if (safeName === mainModule) {
          throw new Error(`Main module "${mainModule}" must be JavaScript source`);
        }
        await fs.writeFile(targetPath, new Uint8Array(mod.wasm));
        declaredWasmFiles.push(safeName);
      } else {
        await fs.writeFile(targetPath, mod, 'utf8');
      }
    }

    return { mainModule, declaredWasmFiles };
  }

  private async spawnIsolate(
    name: string,
    factory: () => IWorkerCode | Promise<IWorkerCode>,
    ephemeral: boolean,
  ): Promise<IWarmIsolate> {
    const code = await factory();
    const rootDir = await this.ensureIsolatesDir();
    const seq = this.nextSpawnSeq++;
    const dir = path.join(rootDir, `${hashName(name)}-${seq}`);

    const { mainModule, declaredWasmFiles } = await this.materializeIsolate(dir, code);
    const globalOutbound = normalizeGlobalOutbound(code.globalOutbound);

    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        isolateDir: dir,
        mainModule,
        declaredWasmFiles,
        staticEnv: sanitizeStaticEnv(code.env),
        limits: {
          maxMemoryMb: this.limits.maxMemoryMb,
          maxCpuMs: this.limits.maxCpuMs,
          maxWallMs: this.limits.maxWallMs,
          maxSubrequests: this.limits.maxSubrequests,
          allowedNodeBuiltins: this.limits.allowedNodeBuiltins,
          enforceSsrf: this.limits.enforceSsrf,
          enforceProcessEnv: this.limits.enforceProcessEnv,
        },
        allowedOrigins: this.limits.allowedFetchOrigins,
        hasGlobalOutbound: globalOutbound !== null,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: this.limits.maxMemoryMb,
        maxYoungGenerationSizeMb: Math.max(16, Math.min(32, Math.floor(this.limits.maxMemoryMb / 4))),
      },
    });

    const isolate: IWarmIsolate = {
      key: name,
      dir,
      worker,
      globalOutbound,
      ephemeral,
      pending: new Map(),
      capStreamReaders: new Map(),
      dead: false,
      evicted: false,
    };
    this.allIsolates.add(isolate);

    await new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      let bootTimer: ReturnType<typeof setTimeout> | null = null;
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        if (bootTimer) clearTimeout(bootTimer);
        resolveReady();
      };
      const settleReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (bootTimer) clearTimeout(bootTimer);
        rejectReady(error);
      };

      bootTimer = setTimeout(() => {
        const timeoutErr = this.notifyViolation(
          new IntersectionLimitError(
            'WALL_TIMEOUT',
            `Isolate startup exceeded ${this.limits.maxWallMs}ms wall-clock limit (CF ∩ VPS intersection)`,
            { maxWallMs: this.limits.maxWallMs },
          ),
          name,
        );
        void this.teardownIsolate(isolate, timeoutErr);
        settleReject(timeoutErr);
      }, this.limits.maxWallMs);
      bootTimer.unref();

      worker.on('message', (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || !('type' in raw)) return;
        const msg = raw as TWorkerMessage;
        if (msg.type === 'ready') {
          settleResolve();
          return;
        }
        if (msg.type === 'boot-err') {
          const err = toLimitOrError(msg.limitCode, msg.message, msg.name, msg.details);
          if (err instanceof IntersectionLimitError) {
            this.notifyViolation(err, name);
          }
          void this.teardownIsolate(isolate, err);
          settleReject(err);
          return;
        }
        this.handleWorkerMessage(isolate, msg);
      });

      worker.on('error', (error: Error) => {
        const mapped = isOutOfMemoryWorkerError(error)
          ? this.notifyViolation(
            new IntersectionLimitError(
              'MEMORY_LIMIT_EXCEEDED',
              `Isolate exceeded ${this.limits.maxMemoryMb} MB memory limit (CF ∩ VPS intersection)`,
              { maxMemoryMb: this.limits.maxMemoryMb },
            ),
            name,
          )
          : error;
        this.markDead(isolate, mapped);
        settleReject(mapped);
      });

      worker.on('exit', (exitCode: number) => {
        if (!isolate.dead) {
          const exitErr = new Error(`Isolate worker exited unexpectedly with code ${exitCode}`);
          this.markDead(isolate, exitErr);
          settleReject(exitErr);
        }
      });
    });

    return isolate;
  }

  private dispatchRequest(
    isolate: IWarmIsolate,
    origReq: Request,
    bodyBytes: Uint8Array | null,
    bindings: Record<string, unknown>,
  ): Promise<Response> {
    const id = this.nextRequestId++;
    const manifest = buildCapabilityManifest(bindings);

    return new Promise<Response>((resolveHead, rejectHead) => {
      const wallTimer = setTimeout(() => {
        const timeoutErr = this.notifyViolation(
          new IntersectionLimitError(
            'WALL_TIMEOUT',
            `Request exceeded ${this.limits.maxWallMs}ms wall-clock limit (CF ∩ VPS intersection)`,
            { maxWallMs: this.limits.maxWallMs },
          ),
          isolate.key,
        );
        void this.teardownIsolate(isolate, timeoutErr);
      }, this.limits.maxWallMs);
      wallTimer.unref();

      const onAbort = (): void => {
        if (!isolate.dead) {
          isolate.worker.postMessage({ type: 'abort', id });
        }
      };
      const signal = origReq.signal;
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const cleanupAbort = (): void => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      let completed = false;
      const onComplete = (): void => {
        if (completed) return;
        completed = true;
        clearTimeout(wallTimer);
        cleanupAbort();
        isolate.pending.delete(id);
        if ((isolate.ephemeral || isolate.evicted) && isolate.pending.size === 0) {
          void this.teardownIsolate(isolate);
        }
      };

      const pending: IPendingRequest = {
        id,
        bindings,
        resolveHead,
        rejectHead,
        clearWallTimer: () => clearTimeout(wallTimer),
        cleanupAbort,
        onComplete,
        headSettled: false,
        streamController: null,
      };
      isolate.pending.set(id, pending);

      isolate.worker.postMessage({
        type: 'req',
        id,
        method: origReq.method,
        url: origReq.url,
        headers: [...origReq.headers.entries()],
        body: bodyBytes,
        manifest,
      });
    });
  }

  private handleWorkerMessage(isolate: IWarmIsolate, msg: TWorkerMessage): void {
    if (msg.type === 'cap-req') {
      void this.handleCapabilityRpc(isolate, msg);
      return;
    }
    if (msg.type === 'cap-cancel') {
      const reader = isolate.capStreamReaders.get(msg.capId);
      if (reader) {
        isolate.capStreamReaders.delete(msg.capId);
        void reader.cancel().catch(() => undefined);
      }
      return;
    }
    if (msg.type === 'ready' || msg.type === 'boot-err') {
      return;
    }

    const pending = isolate.pending.get(msg.id);
    if (!pending) return;

    if (msg.type === 'req-err') {
      const err = toLimitOrError(msg.limitCode, msg.message, msg.name, msg.details);
      if (err instanceof IntersectionLimitError) {
        this.notifyViolation(err, isolate.key);
      }
      pending.onComplete();
      if (!pending.headSettled) {
        pending.headSettled = true;
        pending.rejectHead(err);
      }
      return;
    }

    if (msg.type === 'res-head') {
      const headers = new Headers();
      for (const [k, v] of msg.headers) {
        headers.append(k, v);
      }

      if (!msg.hasBody || NULL_BODY_STATUSES.has(msg.status)) {
        pending.headSettled = true;
        pending.onComplete();
        pending.resolveHead(new Response(null, {
          status: msg.status,
          statusText: msg.statusText,
          headers,
        }));
        return;
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          pending.streamController = controller;
        },
        cancel() {
          pending.streamController = null;
          if (!isolate.dead) {
            isolate.worker.postMessage({ type: 'abort', id: pending.id });
          }
          pending.onComplete();
        },
      });
      pending.headSettled = true;
      pending.resolveHead(new Response(stream, {
        status: msg.status,
        statusText: msg.statusText,
        headers,
      }));
      return;
    }

    if (msg.type === 'res-chunk') {
      if (pending.streamController) {
        try {
          pending.streamController.enqueue(msg.chunk);
        } catch {
          pending.streamController = null;
          pending.onComplete();
        }
      }
      return;
    }

    if (msg.type === 'res-end') {
      const controller = pending.streamController;
      pending.streamController = null;
      pending.onComplete();
      if (controller) {
        try {
          controller.close();
        } catch {
          // Ignore already closed stream.
        }
      }
      return;
    }

    if (msg.type === 'res-err') {
      const err = toLimitOrError(msg.limitCode, msg.message, undefined, msg.details);
      if (err instanceof IntersectionLimitError) {
        this.notifyViolation(err, isolate.key);
      }
      const controller = pending.streamController;
      pending.streamController = null;
      pending.onComplete();
      if (controller) {
        try {
          controller.error(err);
        } catch {
          // Ignore already errored stream.
        }
      }
    }
  }

  private async handleCapabilityRpc(isolate: IWarmIsolate, msg: IWorkerCapReqMsg): Promise<void> {
    const postError = (error: unknown): void => {
      if (isolate.dead) return;
      isolate.worker.postMessage({
        type: 'cap-res',
        capId: msg.capId,
        ok: false,
        error: {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
      });
    };

    try {
      if (msg.binding === '__GLOBAL_OUTBOUND__') {
        if (!isolate.globalOutbound) {
          postError(new Error('globalOutbound is not configured on this isolate'));
          return;
        }
        await this.executeFetchCapability(isolate, msg.capId, isolate.globalOutbound, msg.args);
        return;
      }

      const pending = msg.reqId !== null ? isolate.pending.get(msg.reqId) : undefined;
      if (!pending) {
        postError(new Error('Capability request has no active request context'));
        return;
      }

      const target = pending.bindings[msg.binding];
      const kind = classifyCapability(msg.binding, target);
      if (!kind || kind !== msg.kind || !target) {
        postError(new Error(`Capability "${msg.binding}" is not granted`));
        return;
      }

      if (kind === 'store') {
        const value = await this.executeStoreCapability(target as IStoreCapability, msg.op, msg.args);
        if (!isolate.dead) {
          isolate.worker.postMessage({ type: 'cap-res', capId: msg.capId, ok: true, value });
        }
        return;
      }

      if (kind === 'secrets') {
        const value = await this.executeSecretsCapability(target as ISecretsBinding, msg.op, msg.args);
        if (!isolate.dead) {
          isolate.worker.postMessage({ type: 'cap-res', capId: msg.capId, ok: true, value });
        }
        return;
      }

      if (kind === 'database') {
        const value = await this.executeDatabaseCapability(target as IDatabaseRpc, msg.op, msg.args);
        if (!isolate.dead) {
          isolate.worker.postMessage({ type: 'cap-res', capId: msg.capId, ok: true, value });
        }
        return;
      }

      await this.executeFetchCapability(isolate, msg.capId, target as ICallerFetch, msg.args);
    } catch (error) {
      postError(error);
    }
  }

  private async executeStoreCapability(
    store: IStoreCapability,
    op: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const key = typeof args.key === 'string' ? args.key : '';
    if (op === 'get') {
      return serializeResponseForCap(await store.get(key));
    }
    if (op === 'conditionalGet') {
      const etag = typeof args.etag === 'string' ? args.etag : null;
      return serializeResponseForCap(await store.conditionalGet(key, etag));
    }
    if (op === 'list') {
      const prefix = typeof args.prefix === 'string' ? args.prefix : '';
      return store.list(prefix);
    }
    if (op === 'put') {
      const body = args.isText === true
        ? (typeof args.body === 'string' ? args.body : '')
        : args.body instanceof Uint8Array
          ? args.body
          : new Uint8Array();
      const meta = args.meta && typeof args.meta === 'object' ? args.meta as IPutMeta : undefined;
      return serializeResponseForCap(await store.put(key, body, meta));
    }
    if (op === 'delete') {
      return serializeResponseForCap(await store.delete(key));
    }
    throw new Error(`Unknown store capability operation: ${op}`);
  }

  private async executeSecretsCapability(
    secrets: ISecretsBinding,
    op: string,
    args: Record<string, unknown>,
  ): Promise<string | null> {
    if (op !== 'get') {
      throw new Error(`Unknown secrets capability operation: ${op}`);
    }
    if (typeof args.name !== 'string') {
      throw new Error('Secrets get requires a string name');
    }
    return secrets.get(args.name);
  }

  private executeDatabaseCapability(
    db: IDatabaseRpc,
    op: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (op === 'query') {
      if (typeof args.sql !== 'string' || !Array.isArray(args.params)) {
        return Promise.reject(new Error('Database query requires sql and params'));
      }
      return db.query(args.sql, args.params);
    }
    if (op === 'batch') {
      if (!Array.isArray(args.statements)) {
        return Promise.reject(new Error('Database batch requires statements array'));
      }
      return db.batch(args.statements as readonly IDatabaseStatement[]);
    }
    if (op === 'migrate') {
      if (!Array.isArray(args.migrations)) {
        return Promise.reject(new Error('Database migrate requires migrations array'));
      }
      return db.migrate(args.migrations as readonly IMigration[]);
    }
    return Promise.reject(new Error(`Unknown database capability operation: ${op}`));
  }

  private async executeFetchCapability(
    isolate: IWarmIsolate,
    capId: number,
    fetcher: ICallerFetch,
    args: Record<string, unknown>,
  ): Promise<void> {
    const method = typeof args.method === 'string' ? args.method : 'GET';
    const url = typeof args.url === 'string' ? args.url : '';
    if (!url) {
      throw new Error('Fetch capability call missing target URL');
    }
    const headers = new Headers();
    if (Array.isArray(args.headers)) {
      for (const entry of args.headers) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          headers.append(entry[0], entry[1]);
        }
      }
    }
    const body = args.body instanceof Uint8Array && method !== 'GET' && method !== 'HEAD'
      ? new Uint8Array(args.body)
      : undefined;
    const forwarded = new Request(url, {
      method,
      headers,
      ...(body ? { body } : {}),
    });

    const response = await fetcher.fetch(forwarded);
    if (isolate.dead) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }

    const isNullBody = NULL_BODY_STATUSES.has(response.status) || response.body === null;
    isolate.worker.postMessage({
      type: 'cap-res-head',
      capId,
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers.entries()],
      hasBody: !isNullBody,
    });

    if (isNullBody) {
      return;
    }

    const reader = response.body.getReader();
    isolate.capStreamReaders.set(capId, reader);
    try {
      while (!isolate.dead) {
        const next = await reader.read();
        if (isolate.dead) break;
        if (next.done) {
          isolate.worker.postMessage({ type: 'cap-res-end', capId });
          break;
        }
        isolate.worker.postMessage({ type: 'cap-res-chunk', capId, chunk: next.value });
      }
    } catch (error) {
      if (!isolate.dead) {
        isolate.worker.postMessage({
          type: 'cap-res-err',
          capId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      isolate.capStreamReaders.delete(capId);
    }
  }

  private notifyViolation(error: IntersectionLimitError, isolateName: string): IntersectionLimitError {
    this.onLimitViolation?.(error, isolateName);
    return error;
  }

  private markDead(isolate: IWarmIsolate, reason: Error): void {
    if (isolate.dead) return;
    isolate.dead = true;
    if (this.warm.get(isolate.key) === isolate) {
      this.warm.delete(isolate.key);
    }
    this.allIsolates.delete(isolate);

    for (const reader of isolate.capStreamReaders.values()) {
      void reader.cancel().catch(() => undefined);
    }
    isolate.capStreamReaders.clear();

    const inflight = [...isolate.pending.values()];
    isolate.pending.clear();
    for (const pending of inflight) {
      pending.clearWallTimer();
      pending.cleanupAbort();
      if (!pending.headSettled) {
        pending.headSettled = true;
        pending.rejectHead(reason);
      } else if (pending.streamController) {
        const ctrl = pending.streamController;
        pending.streamController = null;
        try {
          ctrl.error(reason);
        } catch {
          // Ignore already closed stream.
        }
      }
    }
  }

  private async teardownIsolate(isolate: IWarmIsolate, reason?: Error): Promise<void> {
    this.markDead(isolate, reason ?? new Error('Isolate terminated'));
    await isolate.worker.terminate().catch(() => undefined);
    await fs.rm(isolate.dir, { recursive: true, force: true }).catch(() => undefined);
    this.createdDirs.delete(isolate.dir);
  }
}

export type { IIntersectionLimits, TIntersectionLimitCode };
