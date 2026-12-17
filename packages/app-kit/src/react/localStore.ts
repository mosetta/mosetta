// SSR-safe localStorage store with schema validation, fallback, cross-tab sync, and React hook.
import { useCallback, useSyncExternalStore } from 'react';

export interface IKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IStorageEventLike {
  readonly key: string | null;
}

export interface IStorageEventTarget {
  readonly localStorage?: IKeyValueStorage;
  addEventListener?(type: 'storage', listener: (event: IStorageEventLike) => void): void;
  removeEventListener?(type: 'storage', listener: (event: IStorageEventLike) => void): void;
}

export interface ILocalStoreOptions<T> {
  readonly key: string;
  readonly fallback: T;
  readonly validate?: (value: unknown) => value is T;
  readonly parse?: (raw: string) => unknown;
  readonly serialize?: (value: T) => string;
  readonly storage?: IKeyValueStorage | null;
  readonly targetWindow?: IStorageEventTarget | null;
}

export interface ILocalStore<T> {
  readonly key: string;
  get(): T;
  getServerSnapshot(): T;
  set(next: T | ((prev: T) => T)): T;
  reset(): void;
  subscribe(listener: () => void): () => void;
}

function resolveWindow(explicit: IStorageEventTarget | null | undefined): IStorageEventTarget | null {
  if (explicit !== undefined) return explicit;
  return typeof window !== 'undefined' ? window : null;
}

function resolveStorage(
  explicit: IKeyValueStorage | null | undefined,
  win: IStorageEventTarget | null,
): IKeyValueStorage | null {
  if (explicit !== undefined) return explicit;
  if (!win) return null;
  try {
    return win.localStorage ?? null;
  } catch {
    // safe: restricted storage access (private browsing / sandboxed iframe) degrades to fallback
    return null;
  }
}

function parseRawValue<T>(raw: string | null, options: ILocalStoreOptions<T>): T {
  if (raw === null) return options.fallback;
  try {
    const parsed: unknown = options.parse ? options.parse(raw) : JSON.parse(raw);
    if (options.validate && !options.validate(parsed)) return options.fallback;
    return parsed as T;
  } catch {
    // fallback: corrupt JSON or invalid stored payload reverts cleanly to fallback
    return options.fallback;
  }
}

function readRawFromStorage(storage: IKeyValueStorage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    // safe: storage read error degrades to fallback without crashing render
    return null;
  }
}

/**
 * Creates an SSR-safe persistent localStorage store with validation, fallback, and
 * `useSyncExternalStore`-compatible snapshots and subscriptions.
 */
export function createLocalStore<T>(options: ILocalStoreOptions<T>): ILocalStore<T> {
  const listeners = new Set<() => void>();
  let initialized = false;
  let lastRaw: string | null | undefined = undefined;
  let cachedValue: T = options.fallback;

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function currentStorage(): IKeyValueStorage | null {
    return resolveStorage(options.storage, resolveWindow(options.targetWindow));
  }

  function get(): T {
    const storage = currentStorage();
    if (!storage) return initialized ? cachedValue : options.fallback;
    const raw = readRawFromStorage(storage, options.key);
    if (initialized && raw === lastRaw) return cachedValue;
    lastRaw = raw;
    cachedValue = parseRawValue(raw, options);
    initialized = true;
    return cachedValue;
  }

  function getServerSnapshot(): T {
    return options.fallback;
  }

  function set(next: T | ((prev: T) => T)): T {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(get()) : next;
    const serialized = options.serialize ? options.serialize(value) : JSON.stringify(value);
    cachedValue = value;
    lastRaw = serialized;
    initialized = true;
    const storage = currentStorage();
    if (storage) {
      try {
        storage.setItem(options.key, serialized);
      } catch {
        // safe: QuotaExceededError or SecurityError keeps updated in-memory snapshot without crashing
      }
    }
    notify();
    return value;
  }

  function reset(): void {
    cachedValue = options.fallback;
    lastRaw = null;
    initialized = true;
    const storage = currentStorage();
    if (storage) {
      try {
        storage.removeItem(options.key);
      } catch {
        // safe: storage removal error keeps fallback in-memory snapshot
      }
    }
    notify();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    const win = resolveWindow(options.targetWindow);
    const onStorage = (event: IStorageEventLike): void => {
      if (event.key !== null && event.key !== options.key) return;
      initialized = false;
      notify();
    };
    if (listeners.size === 1) win?.addEventListener?.('storage', onStorage);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) win?.removeEventListener?.('storage', onStorage);
    };
  }

  return { key: options.key, get, getServerSnapshot, set, reset, subscribe };
}

/** Subscribes a React component to an SSR-safe `ILocalStore<T>` via `useSyncExternalStore`. */
export function useLocalStore<T>(
  store: ILocalStore<T>,
): readonly [T, (next: T | ((prev: T) => T)) => void, () => void] {
  const value = useSyncExternalStore(store.subscribe, store.get, store.getServerSnapshot);
  const setValue = useCallback((next: T | ((prev: T) => T)): void => {
    store.set(next);
  }, [store]);
  const resetValue = useCallback((): void => {
    store.reset();
  }, [store]);
  return [value, setValue, resetValue] as const;
}
