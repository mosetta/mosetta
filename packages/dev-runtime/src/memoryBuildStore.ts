// Pure in-RAM atomic build artifact store, lock gate, status holder, and instant SSE push hub.
// Shared across `mosetta dev` (CLI), `createMemoryDevRuntime`, and portless test runners —
// eliminating temporary `/tmp/mosetta-static-*` directories and 40ms/200ms filesystem polling.
import crypto from 'node:crypto';
import type { IFetcher } from './diskFetcher';
import { createMemoryFetcher } from './memoryFetcher';
import type { TMemoryFileInit } from './memoryFetcher';

export interface IDevBuildStatus {
  readonly ok: boolean;
  readonly build: string | null;
  readonly typescript: string | null;
  readonly runtime: string | null;
  readonly stamp: string;
}

export type TDevBuildStoreEvent = 'status' | 'reload';
export type TDevBuildStoreListener = (event: TDevBuildStoreEvent) => void;

export interface IPublishResult {
  readonly written: number;
  readonly unchanged: number;
}

export interface IMemoryBuildStore {
  /** Current normalized artifact map (`current/public/...`, `current/private/...`, etc.). */
  readonly files: ReadonlyMap<string, Uint8Array>;
  /** `IFetcher` serving current artifacts (plus synthetic `dev.json` / `reload` for compatibility). */
  readonly fetcher: IFetcher;
  /** Atomically swaps the served build tree in RAM while preserving `last-modified` on unchanged files. */
  publish(files: TMemoryFileInit): IPublishResult;
  /** Marks a rebuild in progress; requests awaiting `waitUnlocked()` pause until `unlock()`. */
  lock(): void;
  /** Releases the rebuild gate, waking all waiting requests immediately (0 ms). */
  unlock(): void;
  /** Returns true while a rebuild lock is active. */
  isLocked(): boolean;
  /** Resolves immediately if unlocked, or as soon as `unlock()`, `signal`, or `timeoutMs` fires. */
  waitUnlocked(signal?: AbortSignal, timeoutMs?: number): Promise<void>;
  /** Records a build, TypeScript, or runtime error (or clears it with null/empty) and pushes status immediately. */
  report(section: 'build' | 'typescript' | 'runtime', message: string | null | undefined): void;
  /** Increments the code-edit reload counter and pushes reload immediately to all SSE listeners. */
  bumpReload(): void;
  /** Current build/typecheck status snapshot. */
  status(): IDevBuildStatus;
  /** Compact JSON string of `status()`. */
  statusJson(): string;
  /** Current code-edit reload generation. */
  reloadCount(): number;
  /** Subscribes to instant `'status'` and `'reload'` notifications; returns unsubscribe function. */
  subscribe(listener: TDevBuildStoreListener): () => void;
}

interface ITrackedEntry {
  readonly bytes: Uint8Array;
  readonly hash: string;
  readonly lastModified: string;
}

const TEXT_ENCODER = new TextEncoder();

function sha1Hex(bytes: Uint8Array | string): string {
  return crypto.createHash('sha1').update(bytes).digest('hex');
}

function normalizeBuildKey(rawKey: string): string | null {
  const key = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!key) return null;
  if (
    key === 'current'
    || key.startsWith('current/')
    || key === 'dev.json'
    || key === 'reload'
    || key === 'lock'
  ) {
    return key;
  }
  return `current/${key}`;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string'
    ? TEXT_ENCODER.encode(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

export function createMemoryBuildStore(initialFiles?: TMemoryFileInit): IMemoryBuildStore {
  let tracked = new Map<string, ITrackedEntry>();
  let currentFiles = new Map<string, Uint8Array>();
  let innerFetcher: IFetcher = createMemoryFetcher(currentFiles, { writable: false });

  let locked = false;
  let unlockWaiters: Array<() => void> = [];
  let reloads = 0;
  let buildError: string | null = null;
  let typescriptError: string | null = null;
  let runtimeError: string | null = null;
  let currentStatus: IDevBuildStatus = { ok: true, build: null, typescript: null, runtime: null, stamp: '' };
  let currentStatusJson = JSON.stringify(currentStatus);

  const listeners = new Set<TDevBuildStoreListener>();

  const notify = (event: TDevBuildStoreEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one broken stream cannot affect others.
      }
    }
  };

  const recomputeStatus = (): void => {
    const ok = !buildError && !typescriptError && !runtimeError;
    const effectiveBuild = buildError ?? runtimeError;
    const stamp = ok
      ? ''
      : sha1Hex(`${buildError ?? ''}\u0000${typescriptError ?? ''}\u0000${runtimeError ?? ''}`).slice(0, 12);
    const next: IDevBuildStatus = {
      ok,
      build: effectiveBuild,
      typescript: typescriptError,
      runtime: runtimeError,
      stamp,
    };
    const nextJson = JSON.stringify(next);
    if (nextJson === currentStatusJson) return;
    currentStatus = next;
    currentStatusJson = nextJson;
    notify('status');
  };

  const publish = (nextInit: TMemoryFileInit): IPublishResult => {
    const entries = nextInit instanceof Map
      ? [...nextInit.entries()]
      : Object.entries(nextInit);
    const nextTracked = new Map<string, ITrackedEntry>();
    const nextFiles = new Map<string, Uint8Array>();
    const nowUtc = new Date().toUTCString();
    let written = 0;
    let unchanged = 0;

    for (const [rawKey, rawValue] of entries) {
      const key = normalizeBuildKey(rawKey);
      if (!key) continue;
      const bytes = toBytes(rawValue);
      const hash = sha1Hex(bytes);
      const prev = tracked.get(key);
      if (prev && prev.hash === hash) {
        nextTracked.set(key, prev);
        nextFiles.set(key, prev.bytes);
        unchanged += 1;
      } else {
        const copy = new Uint8Array(bytes);
        nextTracked.set(key, { bytes: copy, hash, lastModified: nowUtc });
        nextFiles.set(key, copy);
        written += 1;
      }
    }

    // Single atomic reference swap in memory.
    tracked = nextTracked;
    currentFiles = nextFiles;
    innerFetcher = createMemoryFetcher(currentFiles, { writable: false });
    runtimeError = null;
    recomputeStatus();
    return { written, unchanged };
  };

  if (initialFiles) {
    publish(initialFiles);
  }

  const fetcher: IFetcher = {
    async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
      const request = input instanceof Request
        ? (init ? new Request(input, init) : input)
        : new Request(input, init);
      const rel = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '').replace(/\/+$/, '');
      if (rel === 'dev.json') {
        const bytes = TEXT_ENCODER.encode(currentStatusJson);
        return new Response(request.method.toUpperCase() === 'HEAD' ? null : bytes, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.byteLength),
          },
        });
      }
      if (rel === 'reload') {
        const bytes = TEXT_ENCODER.encode(String(reloads));
        return new Response(request.method.toUpperCase() === 'HEAD' ? null : bytes, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.byteLength),
          },
        });
      }
      if (rel === 'lock') {
        return locked
          ? new Response('locked', { status: 200 })
          : new Response('not found', { status: 404 });
      }
      const response = await innerFetcher.fetch(request);
      if (response.status === 200) {
        const entry = tracked.get(rel);
        if (entry) {
          const headers = new Headers(response.headers);
          headers.set('last-modified', entry.lastModified);
          return new Response(response.body, { status: response.status, headers });
        }
      }
      return response;
    },
  };

  return {
    get files(): ReadonlyMap<string, Uint8Array> {
      return currentFiles;
    },
    fetcher,
    publish,
    lock(): void {
      locked = true;
    },
    unlock(): void {
      if (!locked) return;
      locked = false;
      const waiters = unlockWaiters;
      unlockWaiters = [];
      for (const wake of waiters) wake();
    },
    isLocked(): boolean {
      return locked;
    },
    waitUnlocked(signal?: AbortSignal, timeoutMs = 5000): Promise<void> {
      if (!locked || signal?.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          const idx = unlockWaiters.indexOf(done);
          if (idx >= 0) unlockWaiters.splice(idx, 1);
          resolve();
        };
        unlockWaiters.push(done);
        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          timer = setTimeout(done, timeoutMs);
        }
        signal?.addEventListener('abort', done, { once: true });
      });
    },
    report(section: 'build' | 'typescript' | 'runtime', message: string | null | undefined): void {
      const value = message ? String(message) : null;
      if (section === 'build') {
        buildError = value;
      } else if (section === 'typescript') {
        typescriptError = value;
      } else {
        runtimeError = value;
      }
      recomputeStatus();
    },
    bumpReload(): void {
      reloads += 1;
      notify('reload');
    },
    status(): IDevBuildStatus {
      return currentStatus;
    },
    statusJson(): string {
      return currentStatusJson;
    },
    reloadCount(): number {
      return reloads;
    },
    subscribe(listener: TDevBuildStoreListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
