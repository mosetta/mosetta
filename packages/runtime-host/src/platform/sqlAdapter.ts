import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { objectStoreFetch } from '@mosetta/host-platform/platform';
import type { IObjectStore, IObjectStoreObject } from '@mosetta/host-platform/platform';
import { StoreError } from '@mosetta/stores';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';

export interface INativeQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly changes?: number;
  readonly lastRowId?: number | null;
}

export interface INativeDatabaseBinding {
  query(sql: string, params?: readonly unknown[]): Promise<INativeQueryResult>;
  batch(statements: readonly { readonly sql: string; readonly params?: readonly unknown[] }[]): Promise<readonly INativeQueryResult[]>;
  migrate(migrations: readonly { readonly name: string; readonly sql: string }[]): Promise<readonly string[]>;
}

export interface INativeStoreBinding {
  readonly supportsConditionalWrites?: boolean;
  get(key: string, bucket?: string): Promise<{
    readonly found: boolean;
    readonly body?: string;
    readonly bodyBase64?: string;
    readonly contentType?: string;
    readonly etag?: string;
    readonly size?: number;
  }>;
  put(
    key: string,
    body: string | Uint8Array,
    opts?: {
      readonly bucket?: string;
      readonly contentType?: string;
      readonly cacheControl?: string;
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
    },
  ): Promise<{ readonly ok: boolean; readonly size: number; readonly etag?: string; readonly preconditionFailed?: boolean }>;
  head(key: string, bucket?: string): Promise<{
    readonly found: boolean;
    readonly contentType?: string;
    readonly etag?: string;
    readonly size?: number;
  }>;
  delete(key: string, bucket?: string): Promise<{ readonly deleted: boolean }>;
  list(prefix?: string, bucket?: string, limit?: number): Promise<{
    readonly items: readonly { readonly key: string; readonly size: number; readonly contentType?: string; readonly etag?: string }[];
    readonly isTruncated: boolean;
  }>;
}

export interface INativeSecretsBinding {
  get(name: string): Promise<string | null>;
}

export interface INativeInvokeBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface INativeWorkerEnv {
  readonly CACHE?: import('@mosetta/server-action/server').IPublicCache;
  readonly DATABASE: INativeDatabaseBinding;
  readonly STORE: INativeStoreBinding;
  readonly SECRETS: INativeSecretsBinding;
  readonly INVOKE: INativeInvokeBinding;
}

interface IPreparedPayload {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function mapRowsToObjects<T>(result: INativeQueryResult): T[] {
  const { columns, rows } = result;
  return rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i += 1) {
      obj[columns[i]] = row[i];
    }
    return obj as T;
  });
}

class NativeSqlStatement implements ISqlStatement {
  readonly payload: IPreparedPayload;

  private readonly db: INativeDatabaseBinding;

  constructor(db: INativeDatabaseBinding, sql: string, params: readonly unknown[] = []) {
    this.db = db;
    this.payload = { sql, params };
  }

  bind(...values: unknown[]): ISqlStatement {
    return new NativeSqlStatement(this.db, this.payload.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const { results } = await this.all<T>();
    return results.length > 0 ? results[0] : null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const raw = await this.db.query(this.payload.sql, this.payload.params);
    return { results: mapRowsToObjects<T>(raw) };
  }

  async run(): Promise<{ meta: { changes?: number } }> {
    const raw = await this.db.query(this.payload.sql, this.payload.params);
    return { meta: { changes: Number(raw.changes ?? 0) } };
  }
}

/**
 * Adapts the zero-hop `mosetta-rt` `env.DATABASE` binding to `@mosetta/tenancy`'s `ISqlDatabase`.
 * Preserves atomic multi-statement transactions via `env.DATABASE.batch(...)`.
 */
export function createNativeSqlDatabase(db: INativeDatabaseBinding): ISqlDatabase {
  return {
    prepare(sql: string): ISqlStatement {
      return new NativeSqlStatement(db, sql);
    },
    async batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]> {
      const payloads = statements.map((stmt) => (stmt as NativeSqlStatement).payload);
      const rawResults = await db.batch(payloads);
      return rawResults.map((res) => ({ meta: { changes: Number(res.changes ?? 0) } }));
    },
  };
}

/**
 * Adapts the zero-hop `mosetta-rt` `env.INVOKE` binding to an `IHttpFetcher` targeting a
 * specific system or project worker inside the same `mosetta-rt` process.
 */
export function createNativeInvokeFetcher(
  invoke: INativeInvokeBinding,
  targetWorker: string,
): IHttpFetcher {
  return {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request && init === undefined ? input : new Request(input, init);
      const headers = new Headers(req.headers);
      headers.set('x-mosetta-target-worker', targetWorker);
      return invoke.fetch(new Request(req, { headers }));
    },
  };
}

/** Decodes standard base64 into exact binary bytes (pure Web API, zero Node Buffer dep). */
export function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Encodes raw bytes into standard base64 (pure Web API, zero Node Buffer dep). */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// The portable bucket API strips HTTP quotes. Native comparisons use the quoted wire value.
function nativeTag(tag: string): string {
  return tag === '*' || tag.startsWith('"') ? tag : `"${tag}"`;
}

/** Adapts `mosetta-rt` `env.STORE` for a single bucket to `@mosetta/host-platform`'s `IObjectStore`. */
export function createNativeObjectStore(store: INativeStoreBinding, bucket: string): IObjectStore {
  return {
    async head(key: string): Promise<IObjectStoreObject | null> {
      const meta = await store.head(key, bucket);
      if (!meta.found) return null;
      return {
        key,
        size: meta.size ?? 0,
        etag: meta.etag ?? '',
        httpMetadata: meta.contentType ? { contentType: meta.contentType } : undefined,
      };
    },
    async get(key, options): Promise<IObjectStoreObject | null> {
      const res = await store.get(key, bucket);
      if (!res.found) return null;
      const { etagMatches, etagDoesNotMatch } = options?.onlyIf ?? {};
      const matches = (tag: string): boolean => tag === '*' || (res.etag !== undefined && nativeTag(res.etag) === nativeTag(tag));
      if ((etagMatches !== undefined && !matches(etagMatches)) || (etagDoesNotMatch !== undefined && matches(etagDoesNotMatch))) {
        return { key, size: res.size ?? 0, etag: res.etag ?? '' };
      }
      const bytes = res.bodyBase64 !== undefined
        ? decodeBase64Bytes(res.bodyBase64)
        : new TextEncoder().encode(res.body ?? '');
      const body = new ReadableStream<Uint8Array>({
        start(controller): void {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      });
      return {
        key,
        size: res.size ?? bytes.byteLength,
        etag: res.etag ?? '',
        httpMetadata: res.contentType ? { contentType: res.contentType } : undefined,
        body,
      };
    },
    async list(options?: { readonly prefix?: string; readonly limit?: number }): Promise<{
      readonly objects: readonly { readonly key: string; readonly size: number; readonly etag: string; readonly uploaded: Date }[];
      readonly truncated: boolean;
    }> {
      const listed = await store.list(options?.prefix ?? '', bucket, options?.limit ?? 1000);
      const uploaded = new Date();
      return {
        objects: listed.items.map((item) => ({
          key: item.key,
          size: item.size,
          etag: item.etag ?? '',
          uploaded,
        })),
        truncated: listed.isTruncated,
      };
    },
    async put(key, value, options): Promise<IObjectStoreObject | null> {
      const { onlyIf, httpMetadata } = options ?? {};
      if (onlyIf && store.supportsConditionalWrites !== true) {
        throw new StoreError('Native store does not support atomic conditional writes', { status: 503 });
      }
      const { etagMatches, etagDoesNotMatch } = onlyIf ?? {};
      const bytes = typeof value === 'string' ? value : new Uint8Array(value);
      const res = await store.put(key, bytes, {
        bucket,
        contentType: httpMetadata?.contentType,
        cacheControl: httpMetadata?.cacheControl,
        ...(etagMatches !== undefined ? { ifMatch: nativeTag(etagMatches) } : {}),
        ...(etagDoesNotMatch !== undefined ? { ifNoneMatch: nativeTag(etagDoesNotMatch) } : {}),
      });
      if (res.preconditionFailed) return null;
      if (!res.ok) throw new StoreError('Native store write failed', { status: 503 });
      return { key, size: res.size, etag: res.etag ?? '' };
    },
    async delete(key: string): Promise<void> {
      await store.delete(key, bucket);
    },
  };
}

/** Composes an in-isolate `fetch` backed by `mosetta-storage` across all four standard Mosetta buckets. */
export function createNativeStoreFetch(
  store: INativeStoreBinding,
  endpoint: string,
  buckets: {
    readonly code?: string;
    readonly codePrivate?: string;
    readonly projects?: string;
    readonly cdn?: string;
  } = {},
): typeof fetch {
  const code = buckets.code ?? 'code';
  const codePrivate = buckets.codePrivate ?? 'code-private';
  const projects = buckets.projects ?? 'projects';
  const cdn = buckets.cdn ?? 'cdn';
  const releaseContract = store.supportsConditionalWrites === true ? { atomicReleaseWrites: true } : {};
  return objectStoreFetch(
    createNativeObjectStore(store, cdn),
    { endpoint, bucket: cdn },
    objectStoreFetch(
      createNativeObjectStore(store, projects),
      { endpoint, bucket: projects },
      objectStoreFetch(
        createNativeObjectStore(store, codePrivate),
        { endpoint, bucket: codePrivate, ...releaseContract },
        objectStoreFetch(createNativeObjectStore(store, code), { endpoint, bucket: code, ...releaseContract }),
      ),
    ),
  );
}
