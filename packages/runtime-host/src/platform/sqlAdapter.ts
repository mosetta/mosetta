import type { IHttpFetcher } from '@mosetta/host-platform/internal';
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
  get(key: string, bucket?: string): Promise<{
    readonly found: boolean;
    readonly body?: string;
    readonly contentType?: string;
    readonly etag?: string;
    readonly size?: number;
  }>;
  put(
    key: string,
    body: string | Uint8Array,
    opts?: { readonly bucket?: string; readonly contentType?: string },
  ): Promise<{ readonly ok: boolean; readonly size: number; readonly etag?: string }>;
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
