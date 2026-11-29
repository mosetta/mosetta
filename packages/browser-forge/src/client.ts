import { ForgeBuildError } from './errors';
import type { ITypeDiagnostic } from './tsLanguageService';
import type { IHydrationReport } from './packageStore';
import { createDomSandboxEvaluator } from './sandboxEvaluate';
import type { ISandboxEvaluator } from './sandboxEvaluate';

export interface IBrowserForgeAssets {
  /** URL of the bundled Web Worker script (`worker.bundle.mjs`). */
  readonly workerUrl: string;
  /** URL of `esbuild.wasm`. */
  readonly esbuildWasmUrl: string;
  /** URL of `typescript.esm.mjs`. */
  readonly typescriptUrl: string;
  /** URL of `ts-libs.tgz` (`lib.es*.d.ts` + `lib.dom*.d.ts`). */
  readonly tsLibsUrl: string;
}

export interface IBrowserForgeConfig {
  readonly assets: IBrowserForgeAssets;
  /** URL builder for fetching an individual npm tarball (`GET /__mosetta__/forge/npm/<name>/<version>.tgz`). */
  readonly tarballUrl: (name: string, version: string) => string;
  /** Optional URL of the fixed framework mega-bundle (`GET /__mosetta__/forge/framework/<key>.tar`). */
  readonly frameworkBundleUrl?: string | null;
  /** Name of the browser `Cache API` store (defaults to `mosetta-forge-v1`). */
  readonly cacheName?: string;
  /** Idle duration in ms before terminating the worker to free RAM (defaults to 5 minutes). */
  readonly idleMs?: number;
  /** Per-operation timeout in ms (defaults to 45 seconds). */
  readonly timeoutMs?: number;
}

export interface IForgeBuildInput {
  readonly files: Readonly<Record<string, string>>;
  readonly released: readonly string[];
  readonly mode?: 'production' | 'development';
  readonly check?: boolean;
  readonly frameworkBundleUrl?: string | null;
}

export interface IForgeBuildArtifact {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface IForgeBuildOutput {
  readonly ok: boolean;
  readonly stage?: 'lock' | 'install' | 'typecheck' | 'build';
  readonly output: string;
  readonly diagnostics?: readonly ITypeDiagnostic[];
  readonly files?: readonly IForgeBuildArtifact[];
  readonly times: {
    readonly hydrateMs?: number;
    readonly typecheckMs?: number;
    readonly buildMs?: number;
    readonly totalMs: number;
  };
  readonly hydration?: IHydrationReport;
}

interface IWorkerEnvelope {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

/**
 * Main-thread client managing the browser forge Web Worker and its null-origin sandboxed
 * `evaluate()` iframe. Lazily boots on first build, serializes requests, and terminates the worker
 * after an idle period to reclaim browser memory.
 */
export class BrowserForgeClient {
  private worker: Worker | null = null;

  private sandbox: ISandboxEvaluator | null = null;

  private initPromise: Promise<void> | null = null;

  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  private nextId = 1;

  private queue: Promise<unknown> = Promise.resolve();

  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly idleMs: number;

  private readonly timeoutMs: number;

  constructor(private readonly config: IBrowserForgeConfig) {
    this.idleMs = config.idleMs ?? 5 * 60_000;
    this.timeoutMs = config.timeoutMs ?? 45_000;
  }

  /** True when the current browser environment supports the forge (Web Worker + WebAssembly + MessageChannel). */
  static isSupported(): boolean {
    return typeof Worker === 'function'
      && typeof WebAssembly === 'object'
      && typeof MessageChannel === 'function'
      && typeof document !== 'undefined';
  }

  /** Run typecheck + build without emitting artifact payloads (`check_code`). */
  checkPalette(input: Omit<IForgeBuildInput, 'check'>): Promise<IForgeBuildOutput> {
    return this.enqueue(() => this.runBuild({ ...input, check: true }));
  }

  /** Run typecheck + build and return emitted artifacts for draft upload (`build_draft`). */
  buildDraft(input: Omit<IForgeBuildInput, 'check'>): Promise<IForgeBuildOutput> {
    return this.enqueue(() => this.runBuild({ ...input, check: false }));
  }

  /** Terminate the worker and sandbox iframe immediately to free memory. */
  dispose(): void {
    this.teardown(new ForgeBuildError('browser forge disposed'));
  }

  private teardown(reason: Error): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const waiter of this.pending.values()) {
      waiter.reject(reason);
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.sandbox?.dispose();
    this.sandbox = null;
    this.initPromise = null;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private bumpIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, this.idleMs);
  }

  private ensureReady(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const worker = new Worker(this.config.assets.workerUrl, { type: 'module' });
      this.worker = worker;
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as IWorkerEnvelope | null;
        if (!msg || typeof msg.id !== 'number') return;
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new ForgeBuildError(msg.error ?? 'browser forge worker error'));
      };
      worker.onerror = (ev: ErrorEvent) => {
        this.teardown(new ForgeBuildError(ev.message || 'browser forge worker crashed', { retryable: true }));
      };

      const sandbox = await createDomSandboxEvaluator(document, this.timeoutMs);
      this.sandbox = sandbox;

      await this.callWorker('init', {
        esbuildWasmUrl: this.config.assets.esbuildWasmUrl,
        typescriptUrl: this.config.assets.typescriptUrl,
        tsLibsUrl: this.config.assets.tsLibsUrl,
        cacheName: this.config.cacheName ?? 'mosetta-forge-v1',
        tarballUrlTemplate: this.config.tarballUrl('__PKG__', '__VER__'),
        frameworkBundleUrl: this.config.frameworkBundleUrl ?? null,
      }, [sandbox.workerPort]);
    })();
    this.initPromise.catch(() => {
      this.dispose();
    });
    return this.initPromise;
  }

  private async runBuild(input: IForgeBuildInput): Promise<IForgeBuildOutput> {
    this.bumpIdle();
    await this.ensureReady();
    const res = await this.callWorker('buildPalette', {
      files: input.files,
      released: input.released,
      mode: input.mode ?? 'production',
      check: input.check === true,
      frameworkBundleUrl: input.frameworkBundleUrl ?? this.config.frameworkBundleUrl ?? null,
    }) as IForgeBuildOutput;
    this.bumpIdle();
    return res;
  }

  private callWorker(op: string, payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<unknown> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new ForgeBuildError('browser forge worker is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ForgeBuildError(`browser forge op "${op}" timed out after ${this.timeoutMs}ms`, {
          retryable: true,
          details: { op, timeoutMs: this.timeoutMs },
        }));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      worker.postMessage({ id, op, payload, ...(transfer.length ? { port: transfer[0] } : {}) }, transfer);
    });
  }
}
