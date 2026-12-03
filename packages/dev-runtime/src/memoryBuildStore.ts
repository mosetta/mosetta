// Pure in-RAM atomic build artifact store, lock gate, status holder, and instant SSE push hub.
// Shared across `mosetta dev` (CLI), `createMemoryDevRuntime`, and portless test runners —
// eliminating temporary `/tmp/mosetta-static-*` directories and 40ms/200ms filesystem polling.
import crypto from 'node:crypto';
import type { IFetcher } from './diskFetcher';
import { toRequest } from './fetcherUtils';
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
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly fetcher: IFetcher;
  readonly buildRevision: number;
  publish(files: TMemoryFileInit): IPublishResult;
  lock(): void;
  unlock(): void;
  isLocked(): boolean;
  waitUnlocked(signal?: AbortSignal, timeoutMs?: number): Promise<void>;
  report(section: 'build' | 'typescript' | 'runtime', message: string | null | undefined): void;
  bumpReload(): void;
  status(): IDevBuildStatus;
  statusJson(): string;
  reloadCount(): number;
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

function syntheticBytesResponse(text: string, method: string): Response {
  const bytes = TEXT_ENCODER.encode(text);
  return new Response(method === 'HEAD' ? null : bytes, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.byteLength),
    },
  });
}

class MemoryBuildStoreImpl implements IMemoryBuildStore {
  private tracked = new Map<string, ITrackedEntry>();

  private currentFiles = new Map<string, Uint8Array>();

  private innerFetcher: IFetcher = createMemoryFetcher(this.currentFiles, { writable: false });

  private locked = false;

  private unlockWaiters: Array<() => void> = [];

  private reloads = 0;

  private revision = 0;

  private buildError: string | null = null;

  private typescriptError: string | null = null;

  private runtimeError: string | null = null;

  private currentStatus: IDevBuildStatus = { ok: true, build: null, typescript: null, runtime: null, stamp: '' };

  private currentStatusJson = JSON.stringify(this.currentStatus);

  private readonly listeners = new Set<TDevBuildStoreListener>();

  readonly fetcher: IFetcher;

  constructor(initialFiles?: TMemoryFileInit) {
    this.fetcher = {
      fetch: (input: string | Request, init?: RequestInit): Promise<Response> => this.handleFetch(input, init),
    };
    if (initialFiles) {
      this.publish(initialFiles);
    }
  }

  get files(): ReadonlyMap<string, Uint8Array> {
    return this.currentFiles;
  }

  get buildRevision(): number {
    return this.revision;
  }

  private notify(event: TDevBuildStoreEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // safe: isolate subscriber errors so one broken stream cannot affect others.
      }
    }
  }

  private recomputeStatus(): void {
    const ok = !this.buildError && !this.typescriptError && !this.runtimeError;
    const effectiveBuild = this.buildError ?? this.runtimeError;
    const stamp = ok
      ? ''
      : sha1Hex(`${this.buildError ?? ''}\u0000${this.typescriptError ?? ''}\u0000${this.runtimeError ?? ''}`).slice(0, 12);
    const next: IDevBuildStatus = {
      ok,
      build: effectiveBuild,
      typescript: this.typescriptError,
      runtime: this.runtimeError,
      stamp,
    };
    const nextJson = JSON.stringify(next);
    if (nextJson === this.currentStatusJson) return;
    this.currentStatus = next;
    this.currentStatusJson = nextJson;
    this.notify('status');
  }

  private async handleFetch(input: string | Request, init?: RequestInit): Promise<Response> {
    const request = toRequest(input, init);
    const rel = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '').replace(/\/+$/, '');
    const method = request.method.toUpperCase();
    if (rel === 'dev.json') return syntheticBytesResponse(this.currentStatusJson, method);
    if (rel === 'reload') return syntheticBytesResponse(String(this.reloads), method);
    if (rel === 'lock') {
      return this.locked ? new Response('locked', { status: 200 }) : new Response('not found', { status: 404 });
    }
    const response = await this.innerFetcher.fetch(request);
    if (response.status === 200) {
      const entry = this.tracked.get(rel);
      if (entry) {
        const headers = new Headers(response.headers);
        headers.set('last-modified', entry.lastModified);
        return new Response(response.body, { status: response.status, headers });
      }
    }
    return response;
  }

  publish(nextInit: TMemoryFileInit): IPublishResult {
    const entries = nextInit instanceof Map ? [...nextInit.entries()] : Object.entries(nextInit);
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
      const prev = this.tracked.get(key);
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

    const changed = written > 0 || nextFiles.size !== this.currentFiles.size;
    this.tracked = nextTracked;
    this.currentFiles = nextFiles;
    if (changed) this.revision += 1;
    this.innerFetcher = createMemoryFetcher(this.currentFiles, { writable: false });
    this.runtimeError = null;
    this.recomputeStatus();
    return { written, unchanged };
  }

  lock(): void {
    this.locked = true;
  }

  unlock(): void {
    if (!this.locked) return;
    this.locked = false;
    const waiters = this.unlockWaiters;
    this.unlockWaiters = [];
    for (const wake of waiters) wake();
  }

  isLocked(): boolean {
    return this.locked;
  }

  waitUnlocked(signal?: AbortSignal, timeoutMs = 5000): Promise<void> {
    if (!this.locked || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        const idx = this.unlockWaiters.indexOf(done);
        if (idx >= 0) this.unlockWaiters.splice(idx, 1);
        resolve();
      };
      this.unlockWaiters.push(done);
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(done, timeoutMs);
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  report(section: 'build' | 'typescript' | 'runtime', message: string | null | undefined): void {
    const value = message ? String(message) : null;
    if (section === 'build') {
      this.buildError = value;
    } else if (section === 'typescript') {
      this.typescriptError = value;
    } else {
      this.runtimeError = value;
    }
    this.recomputeStatus();
  }

  bumpReload(): void {
    this.reloads += 1;
    this.notify('reload');
  }

  status(): IDevBuildStatus {
    return this.currentStatus;
  }

  statusJson(): string {
    return this.currentStatusJson;
  }

  reloadCount(): number {
    return this.reloads;
  }

  subscribe(listener: TDevBuildStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export function createMemoryBuildStore(initialFiles?: TMemoryFileInit): IMemoryBuildStore {
  return new MemoryBuildStoreImpl(initialFiles);
}
