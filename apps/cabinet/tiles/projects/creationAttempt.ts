/** Preserve an unresolved creation attempt across reloads without storing interview answers. */
export interface ICreationAttempt {
  readonly requestId: string;
  complete(): void;
}

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

/** Tracks idempotent site creation request IDs in memory and sessionStorage without persisting intent fields. */
export class CreationAttemptStore {
  private static readonly pending = new Map<string, string>();

  static async open(personId: string, operation: 'create' | 'move-in', intent: object): Promise<ICreationAttempt> {
    const encoded = new TextEncoder().encode(JSON.stringify(canonical([personId, operation, intent])));
    const bytes = await crypto.subtle.digest('SHA-256', encoded);
    const key = 'mosetta.creation.' + Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, '0')).join('');
    const storage = CreationAttemptStore.safeSessionStorage();
    const saved = CreationAttemptStore.readSaved(storage, key);
    const requestId = saved && UUID_RE.test(saved) ? saved : crypto.randomUUID();
    CreationAttemptStore.pending.set(key, requestId);
    CreationAttemptStore.writeSaved(storage, key, requestId);
    return {
      requestId,
      complete: () => {
        CreationAttemptStore.pending.delete(key);
        CreationAttemptStore.removeSaved(storage, key);
      },
    };
  }

  private static safeSessionStorage(): Storage | null {
    try {
      return sessionStorage;
    } catch {
      // safe: denied browser storage falls back to in-memory tracking for the current tab
      return null;
    }
  }

  private static readSaved(storage: Storage | null, key: string): string | undefined {
    const inMemory = CreationAttemptStore.pending.get(key);
    if (inMemory) return inMemory;
    try {
      return storage?.getItem(key) ?? undefined;
    } catch {
      // safe: unreadable sessionStorage falls back to generating or using the in-memory attempt id
      return undefined;
    }
  }

  private static writeSaved(storage: Storage | null, key: string, requestId: string): void {
    try {
      storage?.setItem(key, requestId);
    } catch {
      // safe: denied storage write still retains the id in the in-memory map for retries
    }
  }

  private static removeSaved(storage: Storage | null, key: string): void {
    try {
      storage?.removeItem(key);
    } catch {
      // safe: removing a completed receipt is best-effort; server-side idempotency still holds
    }
  }
}

/** @deprecated Use `CreationAttemptStore.open(personId, operation, intent)` instead. */
export function creationAttempt(
  personId: string,
  operation: 'create' | 'move-in',
  intent: object,
): Promise<ICreationAttempt> {
  return CreationAttemptStore.open(personId, operation, intent);
}
