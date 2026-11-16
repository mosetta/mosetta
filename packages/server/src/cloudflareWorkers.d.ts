// The slice of the Workers runtime module the host entrypoints use — the repository carries no
// @cloudflare/workers-types. `cloudflare:workers` is provided by workerd at run time and left
// external by the bundler.
declare module 'cloudflare:workers' {
  export abstract class WorkerEntrypoint<Env = unknown, Props = unknown> {
    protected readonly ctx: { readonly props: Props };

    protected readonly env: Env;

    constructor(ctx: unknown, env: Env);
  }

  /** a cursor over a statement's rows — the counts are whole once it is spent */
  export interface SqlStorageCursor<T = Record<string, unknown>> {
    readonly columnNames: string[];
    readonly rowsRead: number;
    readonly rowsWritten: number;
    raw<R = unknown[]>(): IterableIterator<R>;
    toArray(): T[];
    one(): T;
  }

  /** the SQL of a SQLite-backed object's storage */
  export interface SqlStorage {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T>;
    readonly databaseSize: number;
  }

  export interface DurableObjectState {
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
    readonly storage: {
      readonly sql: SqlStorage;
      /** the closure's statements in one transaction: all apply, or none */
      transactionSync<T>(closure: () => T): T;
    };
  }

  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState;

    protected readonly env: Env;

    // the state is the runtime's; a test may hand in less, when the object never touches it
    constructor(ctx: unknown, env: Env);
  }
}
