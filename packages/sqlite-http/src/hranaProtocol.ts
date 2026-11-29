// Hrana HTTP v2 wire protocol types, client configuration contracts, and URL routing helper.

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
  /** Optional custom shard router mapping projectId to dedicated sqld shard endpoints. */
  readonly shardRouter?: {
    shardFor(projectId: string): {
      readonly id: string;
      readonly url: string;
      readonly namespaceUrl?: string;
      readonly namespaceMode?: 'header' | 'subdomain' | 'path';
      readonly adminUrl?: string;
      readonly authToken?: string;
      readonly adminAuthToken?: string;
    };
  };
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

export interface IHranaNamespaceProvisionResult {
  readonly namespace: string;
  readonly created: boolean;
}

/** Normalizes `libsql://` and HTTP base URLs and builds Hrana `/v2/pipeline` endpoints. */
export class HranaUrlBuilder {
  static normalizeHttpBaseUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    if (trimmed.startsWith('libsql://')) {
      return `https://${trimmed.slice('libsql://'.length)}`;
    }
    return trimmed;
  }

  static buildPipelineUrl(config: IHranaClientConfig): string {
    const base = HranaUrlBuilder.normalizeHttpBaseUrl(config.url);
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
}
