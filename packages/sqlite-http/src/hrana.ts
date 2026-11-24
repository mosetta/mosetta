// Pure Web-API (fetch) client for sqld / libsql-server Hrana HTTP v2 (/v2/pipeline).
// Zero Node.js built-in imports: runs identically in Node.js, workerd, Deno, and edge runtimes.
import { applySqlMigrations, splitSqlStatements } from './migrations';
import type {
  IDatabaseQuery,
  IDatabaseRpc,
  IDatabaseStatement,
  IMigration,
  ISqlDatabase,
  ISqlStatement,
} from './types';

export type THranaValue = { readonly type: 'null' }
  | { readonly type: 'integer'; readonly value: string }
  | { readonly type: 'float'; readonly value: number }
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'blob'; readonly base64: string };

export interface IHranaStmt {
  readonly sql: string;
  readonly args?: readonly THranaValue[];
  readonly want_rows?: boolean;
}

export type THranaBatchCond = { readonly type: 'ok'; readonly step: number }
  | { readonly type: 'error'; readonly step: number }
  | { readonly type: 'not'; readonly cond: THranaBatchCond }
  | { readonly type: 'and'; readonly conds: readonly THranaBatchCond[] }
  | { readonly type: 'or'; readonly conds: readonly THranaBatchCond[] };

export interface IHranaBatchStep {
  readonly condition?: THranaBatchCond;
  readonly stmt: IHranaStmt;
}

export type THranaStreamRequest = { readonly type: 'execute'; readonly stmt: IHranaStmt }
  | { readonly type: 'batch'; readonly batch: { readonly steps: readonly IHranaBatchStep[] } }
  | { readonly type: 'sequence'; readonly sql: string }
  | { readonly type: 'close' };

export interface IHranaPipelineRequest {
  readonly baton: string | null;
  readonly requests: readonly THranaStreamRequest[];
}

export interface IHranaErrorPayload {
  readonly message: string;
  readonly code?: string;
}

export interface IHranaCol {
  readonly name: string | null;
  readonly decltype?: string | null;
}

export interface IHranaStmtResult {
  readonly cols: readonly IHranaCol[];
  readonly rows: readonly (readonly THranaValue[])[];
  readonly affected_row_count: number;
  readonly last_insert_rowid: string | null;
  readonly rows_read?: number;
  readonly rows_written?: number;
}

export interface IHranaBatchResult {
  readonly step_results: readonly (IHranaStmtResult | null)[];
  readonly step_errors: readonly (IHranaErrorPayload | null)[];
}

export type THranaStreamResponse = { readonly type: 'execute'; readonly result: IHranaStmtResult }
  | { readonly type: 'batch'; readonly result: IHranaBatchResult }
  | { readonly type: 'sequence' }
  | { readonly type: 'close' };

export type THranaStreamResult = { readonly type: 'ok'; readonly response: THranaStreamResponse }
  | { readonly type: 'error'; readonly error: IHranaErrorPayload };

export interface IHranaPipelineResponse {
  readonly baton: string | null;
  readonly base_url: string | null;
  readonly results: readonly THranaStreamResult[];
}

export interface IHranaClientConfig {
  /** Base URL of the sqld / libsql-server instance (e.g. `http://127.0.0.1:8080`). */
  readonly url: string;
  /** Optional Bearer token sent via `Authorization: Bearer <token>`. */
  readonly authToken?: string;
  /** Optional tenant namespace routed via header, subdomain, or path prefix. */
  readonly namespace?: string;
  /** How `namespace` is routed when provided (`header` default, `subdomain`, or `path`). */
  readonly namespaceMode?: 'header' | 'subdomain' | 'path';
  /** Header name used when `namespaceMode === 'header'` (defaults to `x-namespace`). */
  readonly namespaceHeader?: string;
  /** Additional HTTP headers attached to every pipeline request. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Enforce `PRAGMA foreign_keys = ON` at the start of every pipeline stream (defaults to `true`). */
  readonly foreignKeys?: boolean;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch;
}

export interface IHranaNamespacePoolConfig {
  /** Base URL of the sqld Hrana endpoint (required unless `namespaceBaseUrl` or `urlForNamespace` is provided). */
  readonly baseUrl?: string;
  /** Optional separate base URL for tenant namespaces (e.g. `http://caddy:8082` in `path` mode); falls back to `baseUrl`. */
  readonly namespaceBaseUrl?: string;
  /** Custom URL builder per normalized namespace. */
  readonly urlForNamespace?: (namespace: string) => string;
  /** Namespace routing mode when using `baseUrl` / `namespaceBaseUrl` (`header` default, `subdomain`, or `path`). */
  readonly namespaceMode?: 'header' | 'subdomain' | 'path';
  /** Header name when `namespaceMode === 'header'` (defaults to `x-namespace`). */
  readonly namespaceHeader?: string;
  /** Optional prefix prepended to normalized project IDs when deriving sqld namespace names. */
  readonly namespacePrefix?: string;
  /** Static Bearer token for Hrana requests. */
  readonly authToken?: string;
  /** Per-namespace Bearer token resolver. */
  readonly authTokenForNamespace?: (namespace: string) => string | undefined;
  /** Optional sqld admin HTTP URL (e.g. `http://127.0.0.1:8081`) for namespace provisioning. */
  readonly adminUrl?: string;
  /** Optional Bearer token for the sqld admin HTTP API. */
  readonly adminAuthToken?: string;
  /** Additional HTTP headers attached to Hrana requests. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Enforce `PRAGMA foreign_keys = ON` on every stream (defaults to `true`). */
  readonly foreignKeys?: boolean;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch;
}

/** Error raised by Hrana HTTP transport, SQLite execution, or namespace provisioning. */
export class HranaError extends Error {
  readonly code?: string;

  readonly status?: number;

  constructor(message: string, options: { code?: string; status?: number } = {}) {
    super(message);
    this.name = 'HranaError';
    this.code = options.code;
    this.status = options.status;
  }
}

const EMPTY_QUERY: IDatabaseQuery = {
  columns: [],
  rows: [],
  changes: 0,
  lastRowId: 0,
  rowsRead: 0,
  rowsWritten: 0,
};

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Encodes a JavaScript SQL parameter value into a Hrana v2 wire value. */
export function encodeHranaValue(value: unknown): THranaValue {
  if (value === null || value === undefined) {
    return { type: 'null' };
  }
  if (typeof value === 'boolean') {
    return { type: 'integer', value: value ? '1' : '0' };
  }
  if (typeof value === 'bigint') {
    return { type: 'integer', value: value.toString() };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite numeric SQL parameter is not supported: ${String(value)}`);
    }
    if (Number.isSafeInteger(value)) {
      return { type: 'integer', value: String(value) };
    }
    return { type: 'float', value };
  }
  if (typeof value === 'string') {
    return { type: 'text', value };
  }
  if (value instanceof Uint8Array) {
    return { type: 'blob', base64: encodeBase64(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { type: 'blob', base64: encodeBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      type: 'blob',
      base64: encodeBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  throw new TypeError(`Unsupported SQL parameter type: ${typeof value}`);
}

/** Decodes a Hrana v2 wire value into its JavaScript representation (`blob` -> `Uint8Array`). */
export function decodeHranaValue(value: THranaValue): unknown {
  switch (value.type) {
    case 'null':
      return null;
    case 'integer':
      return Number(value.value);
    case 'float':
      return Number(value.value);
    case 'text':
      return value.value;
    case 'blob':
      return decodeBase64(value.base64);
    default: {
      const exhaustive: never = value;
      throw new HranaError(`Unknown Hrana value type: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('libsql://')) {
    return `https://${trimmed.slice('libsql://'.length)}`;
  }
  return trimmed;
}

function buildPipelineUrl(config: IHranaClientConfig): string {
  const base = normalizeHttpBaseUrl(config.url);
  if (config.namespace && config.namespaceMode === 'subdomain') {
    const parsed = new URL(base);
    parsed.hostname = `${config.namespace}.${parsed.hostname}`;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = `${basePath}/v2/pipeline`;
    return parsed.toString();
  }
  if (config.namespace && config.namespaceMode === 'path') {
    return `${base}/ns/${encodeURIComponent(config.namespace)}/v2/pipeline`;
  }
  return `${base}/v2/pipeline`;
}

function toDatabaseQuery(result: IHranaStmtResult): IDatabaseQuery {
  const columns = result.cols.map((col, idx) => col.name ?? `col_${idx}`);
  const rows = result.rows.map((row) => row.map(decodeHranaValue));
  const changes = Number(result.affected_row_count ?? 0);
  const lastRowId = result.last_insert_rowid === null || result.last_insert_rowid === undefined
    ? 0
    : Number(result.last_insert_rowid);
  return {
    columns,
    rows,
    changes,
    lastRowId,
    rowsRead: result.rows_read ?? rows.length,
    rowsWritten: result.rows_written ?? changes,
  };
}

function rowToObject<T>(columns: readonly string[], row: readonly unknown[]): T {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i += 1) {
    out[columns[i]] = row[i];
  }
  return out as T;
}

class HranaTransport {
  private readonly pipelineUrl: string;

  private readonly headers: Record<string, string>;

  private readonly foreignKeys: boolean;

  private readonly fetchImpl: typeof fetch;

  constructor(config: IHranaClientConfig) {
    this.pipelineUrl = buildPipelineUrl(config);
    this.foreignKeys = config.foreignKeys ?? true;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...config.headers,
    };
    if (config.authToken) {
      headers.authorization = `Bearer ${config.authToken}`;
    }
    if (config.namespace && (config.namespaceMode ?? 'header') === 'header') {
      headers[config.namespaceHeader ?? 'x-namespace'] = config.namespace;
    }
    this.headers = headers;
  }

  private async sendPipeline(requests: readonly THranaStreamRequest[]): Promise<IHranaPipelineResponse> {
    const body: IHranaPipelineRequest = { baton: null, requests };
    const response = await this.fetchImpl(this.pipelineUrl, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new HranaError(
        `Hrana HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        { status: response.status },
      );
    }
    const payload = (await response.json()) as IHranaPipelineResponse;
    if (!payload || !Array.isArray(payload.results)) {
      throw new HranaError('Malformed Hrana pipeline response: missing results array');
    }
    return payload;
  }

  private assertStreamOk(result: THranaStreamResult | undefined, label: string): THranaStreamResponse {
    if (!result) {
      throw new HranaError(`Missing Hrana stream result for ${label}`);
    }
    if (result.type === 'error') {
      throw new HranaError(result.error.message, { code: result.error.code });
    }
    return result.response;
  }

  async executeOne(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    const requests: THranaStreamRequest[] = [];
    if (this.foreignKeys) {
      requests.push({ type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } });
    }
    const stmtIndex = requests.length;
    requests.push({
      type: 'execute',
      stmt: {
        sql,
        args: params.length > 0 ? params.map(encodeHranaValue) : undefined,
        want_rows: true,
      },
    });
    requests.push({ type: 'close' });

    const payload = await this.sendPipeline(requests);
    if (this.foreignKeys) {
      this.assertStreamOk(payload.results[0], 'PRAGMA foreign_keys');
    }
    const response = this.assertStreamOk(payload.results[stmtIndex], 'execute');
    if (response.type !== 'execute') {
      throw new HranaError(`Expected Hrana execute response, got ${response.type}`);
    }
    return toDatabaseQuery(response.result);
  }

  async executeBatch(
    statements: readonly IDatabaseStatement[],
    transactional: boolean,
  ): Promise<IDatabaseQuery[]> {
    if (statements.length === 0) return [];

    const steps: IHranaBatchStep[] = [];
    if (transactional) {
      // Step 0: acquire write transaction lock atomically
      steps.push({ stmt: { sql: 'BEGIN IMMEDIATE', want_rows: false } });
      for (let i = 0; i < statements.length; i += 1) {
        const s = statements[i];
        steps.push({
          condition: { type: 'ok', step: i },
          stmt: {
            sql: s.sql,
            args: s.params.length > 0 ? s.params.map(encodeHranaValue) : undefined,
            want_rows: true,
          },
        });
      }
      const commitStepIndex = statements.length + 1;
      steps.push({
        condition: { type: 'ok', step: statements.length },
        stmt: { sql: 'COMMIT', want_rows: false },
      });
      // Roll back only if BEGIN IMMEDIATE succeeded and COMMIT did not succeed
      steps.push({
        condition: {
          type: 'and',
          conds: [
            { type: 'ok', step: 0 },
            { type: 'not', cond: { type: 'ok', step: commitStepIndex } },
          ],
        },
        stmt: { sql: 'ROLLBACK', want_rows: false },
      });
    } else {
      for (let i = 0; i < statements.length; i += 1) {
        const s = statements[i];
        steps.push({
          ...(i > 0 ? { condition: { type: 'ok' as const, step: i - 1 } } : {}),
          stmt: {
            sql: s.sql,
            args: s.params.length > 0 ? s.params.map(encodeHranaValue) : undefined,
            want_rows: true,
          },
        });
      }
    }

    const requests: THranaStreamRequest[] = [];
    if (this.foreignKeys) {
      requests.push({ type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } });
    }
    const batchIndex = requests.length;
    requests.push({ type: 'batch', batch: { steps } });
    requests.push({ type: 'close' });

    const payload = await this.sendPipeline(requests);
    if (this.foreignKeys) {
      this.assertStreamOk(payload.results[0], 'PRAGMA foreign_keys');
    }
    const response = this.assertStreamOk(payload.results[batchIndex], 'batch');
    if (response.type !== 'batch') {
      throw new HranaError(`Expected Hrana batch response, got ${response.type}`);
    }

    const { step_results: stepResults, step_errors: stepErrors } = response.result;
    const errorLimit = transactional ? statements.length + 2 : statements.length;
    for (let i = 0; i < errorLimit; i += 1) {
      const err = stepErrors[i];
      if (err) {
        throw new HranaError(err.message, { code: err.code });
      }
    }

    const offset = transactional ? 1 : 0;
    const queries: IDatabaseQuery[] = [];
    for (let i = 0; i < statements.length; i += 1) {
      const stmtResult = stepResults[offset + i];
      if (!stmtResult) {
        throw new HranaError(`Missing Hrana batch step result at index ${offset + i}`);
      }
      queries.push(toDatabaseQuery(stmtResult));
    }
    return queries;
  }
}

class HranaSqlStatement implements ISqlStatement {
  constructor(
    readonly owner: HranaSqlDatabase,
    private readonly transport: HranaTransport,
    readonly sql: string,
    readonly params: readonly unknown[] = [],
  ) {}

  bind(...values: unknown[]): ISqlStatement {
    return new HranaSqlStatement(this.owner, this.transport, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const query = await this.transport.executeOne(this.sql, this.params);
    if (query.rows.length === 0) return null;
    return rowToObject<T>(query.columns, query.rows[0]);
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const query = await this.transport.executeOne(this.sql, this.params);
    return {
      results: query.rows.map((row) => rowToObject<T>(query.columns, row)),
    };
  }

  async run(): Promise<{ meta: { changes?: number } }> {
    const query = await this.transport.executeOne(this.sql, this.params);
    return { meta: { changes: query.changes } };
  }
}

/** Portable `ISqlDatabase` client speaking Hrana HTTP v2 (`/v2/pipeline`). */
export class HranaSqlDatabase implements ISqlDatabase {
  private readonly transport: HranaTransport;

  constructor(config: IHranaClientConfig | HranaTransport) {
    this.transport = config instanceof HranaTransport ? config : new HranaTransport(config);
  }

  prepare(sql: string): ISqlStatement {
    return new HranaSqlStatement(this, this.transport, sql);
  }

  async batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]> {
    if (statements.length === 0) return [];
    const items: IDatabaseStatement[] = statements.map((stmt) => {
      if (!(stmt instanceof HranaSqlStatement) || stmt.owner !== this) {
        throw new HranaError('batch() only accepts statements created by this HranaSqlDatabase instance');
      }
      return { sql: stmt.sql, params: stmt.params };
    });
    const results = await this.transport.executeBatch(items, true);
    return results.map((query) => ({ meta: { changes: query.changes } }));
  }
}

/** Portable `IDatabaseRpc` client speaking Hrana HTTP v2 (`/v2/pipeline`). */
export class HranaDatabaseRpc implements IDatabaseRpc {
  private readonly transport: HranaTransport;

  private readonly sqlDb: HranaSqlDatabase;

  constructor(config: IHranaClientConfig) {
    this.transport = new HranaTransport(config);
    this.sqlDb = new HranaSqlDatabase(this.transport);
  }

  /** Returns an `ISqlDatabase` view sharing the same Hrana transport. */
  asSqlDatabase(): HranaSqlDatabase {
    return this.sqlDb;
  }

  async query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    if (params.length === 0) {
      const statements = splitSqlStatements(sql);
      if (statements.length === 0) return EMPTY_QUERY;
      if (statements.length === 1) {
        return this.transport.executeOne(statements[0], []);
      }
      const results = await this.transport.executeBatch(
        statements.map((stmt) => ({ sql: stmt, params: [] })),
        false,
      );
      return results[results.length - 1] ?? EMPTY_QUERY;
    }
    return this.transport.executeOne(sql, params);
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    return this.transport.executeBatch(statements, true);
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return applySqlMigrations(this.sqlDb, migrations);
  }
}

function normalizeNamespaceName(projectId: string, prefix: string): string {
  const raw = `${prefix}${projectId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!raw) {
    throw new HranaError(`Cannot derive a valid sqld namespace from project id: ${JSON.stringify(projectId)}`);
  }
  return raw;
}

/**
 * Per-project Hrana client cache and optional `sqld` namespace provisioner.
 * Maps Mosetta project IDs to isolated `sqld` namespaces with idempotent provisioning.
 */
export class HranaNamespacePool {
  private readonly rpcs = new Map<string, HranaDatabaseRpc>();

  private readonly provisioned = new Set<string>();

  private readonly inflightProvisions = new Map<string, Promise<{ namespace: string; created: boolean }>>();

  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: IHranaNamespacePoolConfig) {
    if (!config.baseUrl?.trim() && !config.namespaceBaseUrl?.trim() && !config.urlForNamespace) {
      throw new HranaError('HranaNamespacePool requires baseUrl, namespaceBaseUrl, or urlForNamespace');
    }
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  namespaceFor(projectId: string): string {
    return normalizeNamespaceName(projectId, this.config.namespacePrefix ?? '');
  }

  private clientConfigFor(namespace: string): IHranaClientConfig {
    const authToken = this.config.authTokenForNamespace
      ? this.config.authTokenForNamespace(namespace)
      : this.config.authToken;

    if (this.config.urlForNamespace) {
      return {
        url: this.config.urlForNamespace(namespace),
        authToken,
        headers: this.config.headers,
        foreignKeys: this.config.foreignKeys,
        fetchImpl: this.fetchImpl,
      };
    }

    return {
      url: this.config.namespaceBaseUrl?.trim() || this.config.baseUrl!,
      namespace,
      namespaceMode: this.config.namespaceMode ?? 'header',
      namespaceHeader: this.config.namespaceHeader,
      authToken,
      headers: this.config.headers,
      foreignKeys: this.config.foreignKeys,
      fetchImpl: this.fetchImpl,
    };
  }

  /**
   * Provisions the namespace for `projectId` via `sqld` admin API
   * (`POST /v1/namespaces/<ns>/create`), treating 409 / already-exists as idempotent success.
   */
  async provision(projectId: string): Promise<{ namespace: string; created: boolean }> {
    const namespace = this.namespaceFor(projectId);
    if (!this.config.adminUrl) {
      throw new HranaError('Cannot provision namespace: adminUrl is not configured on HranaNamespacePool');
    }
    if (this.provisioned.has(namespace)) {
      return { namespace, created: false };
    }
    const existing = this.inflightProvisions.get(namespace);
    if (existing) return existing;

    const promise = (async (): Promise<{ namespace: string; created: boolean }> => {
      const adminBase = normalizeHttpBaseUrl(this.config.adminUrl!);
      const url = `${adminBase}/v1/namespaces/${encodeURIComponent(namespace)}/create`;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.config.adminAuthToken) {
        headers.authorization = `Bearer ${this.config.adminAuthToken}`;
      }
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: '{}',
      });
      if (response.ok) {
        this.provisioned.add(namespace);
        return { namespace, created: true };
      }
      const detail = (await response.text()).trim();
      if (response.status === 409 || /already\s+exists/i.test(detail)) {
        this.provisioned.add(namespace);
        return { namespace, created: false };
      }
      throw new HranaError(
        `Failed to provision sqld namespace "${namespace}" (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
        { status: response.status },
      );
    })();

    this.inflightProvisions.set(namespace, promise);
    try {
      return await promise;
    } finally {
      this.inflightProvisions.delete(namespace);
    }
  }

  rpcFor(projectId: string): HranaDatabaseRpc {
    const namespace = this.namespaceFor(projectId);
    let rpc = this.rpcs.get(namespace);
    if (!rpc) {
      rpc = new HranaDatabaseRpc(this.clientConfigFor(namespace));
      this.rpcs.set(namespace, rpc);
    }
    return rpc;
  }

  sqlFor(projectId: string): HranaSqlDatabase {
    return this.rpcFor(projectId).asSqlDatabase();
  }

  async ensureRpcFor(projectId: string): Promise<HranaDatabaseRpc> {
    if (this.config.adminUrl) {
      await this.provision(projectId);
    }
    return this.rpcFor(projectId);
  }

  grantFor(projectId: string): () => HranaDatabaseRpc {
    return () => this.rpcFor(projectId);
  }

  clear(): void {
    this.rpcs.clear();
    this.provisioned.clear();
    this.inflightProvisions.clear();
  }
}
