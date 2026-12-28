export type TRuntimeBinarySource
  = | 'explicit'
    | 'env'
    | 'local-release'
    | 'local-debug'
    | 'optional-package';

export interface IResolvedRuntimeBinary {
  readonly path: string;
  readonly source: TRuntimeBinarySource;
}

export interface IRuntimeBinaryResolveOptions {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly packageRoot?: string;
  readonly existsSync?: (candidate: string) => boolean;
  readonly resolvePackage?: (specifier: string) => string | null;
}

export type TRuntimeModuleFormat = 'esm' | 'classic' | 'json' | 'text' | 'wasm' | 'bytes';

export interface IRuntimeModuleEntry {
  readonly format?: TRuntimeModuleFormat;
  readonly source?: string;
  readonly sourceBase64?: string;
}

export interface IRuntimeExecutionLimits {
  readonly cpuTimeMs?: number;
  readonly wallTimeMs?: number;
  readonly memoryMb?: number;
  readonly maxSubrequests?: number;
}

export type TRuntimeContextPolicy = 'reusable' | 'isolated';

export interface IRuntimeModuleDeploy {
  /** A deployment can request its own JS state for every invocation. */
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly tenantKey: string;
  readonly entry?: string;
  readonly modules: Readonly<Record<string, string | IRuntimeModuleEntry>>;
  readonly bindings?: readonly string[];
  readonly version?: number;
  readonly dbNamespace?: string;
  readonly defaultBucket?: string;
  readonly limits?: IRuntimeExecutionLimits;
}

export interface IRuntimeModuleDeployResult {
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly ok: boolean;
  readonly tenantKey: string;
  readonly moduleId: string;
  readonly version: number;
  readonly entry: string;
  readonly moduleCount: number;
  readonly evicted: number;
}

export interface IRuntimeModuleEvict {
  readonly tenantKey?: string;
  readonly projectId?: string;
  readonly moduleId?: string;
}

export interface IRuntimeModuleEvictResult {
  readonly ok: boolean;
  readonly evictedIds: readonly string[];
  readonly contextsEvicted: number;
}

export type TRuntimeRouteTarget
  = | { readonly kind: 'system'; readonly role: 'platform' | 'auth' | 'api' | 'idp' }
    | { readonly kind: 'project'; readonly projectId: string; readonly subdomain?: string }
    | { readonly kind: 'code_static' }
    | { readonly kind: 'cdn_static' }
    | { readonly kind: 's3_api' };

export interface IRuntimeRouteRegistration {
  readonly host: string;
  readonly target?: TRuntimeRouteTarget;
  readonly unregister?: boolean;
}

export interface IRuntimeCacheInvalidation {
  readonly scope?: 'all' | 'project' | 'host' | 'path' | 'registry';
  readonly projectId?: string;
  readonly host?: string;
  readonly path?: string;
}

export interface IRuntimeSecretInput {
  readonly projectId: string;
  readonly name: string;
  readonly value: string;
}

export interface IRuntimeStoragePut {
  readonly bucket: string;
  readonly key: string;
  readonly body?: string;
  readonly bodyBase64?: string;
  readonly contentType?: string;
  readonly cacheControl?: string;
}

export interface IRuntimeSqlMigration {
  readonly name: string;
  readonly sql: string;
}

export interface IRuntimeSqlMigrateResult {
  readonly ok: boolean;
  readonly namespace: string;
  readonly applied: readonly string[];
}

export interface IRuntimeLogEntry {
  readonly seq: number;
  readonly tsMs: number;
  readonly level: string;
  readonly category: string;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
}

export interface IRuntimeLogsOptions {
  readonly follow?: boolean;
  readonly format?: 'ndjson' | 'sse';
  readonly signal?: AbortSignal;
}

export interface IRuntimeModuleSummary {
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly tenantKey: string;
  readonly moduleId: string;
  readonly version: number;
  readonly entry: string;
  readonly moduleCount: number;
  readonly bindings: readonly string[];
  readonly dbNamespace: string;
  readonly defaultBucket: string;
}

export interface IRuntimeRouteSummary {
  readonly host: string;
  readonly kind: string;
  readonly role?: string;
  readonly projectId?: string;
}

export interface IRuntimeStatus {
  readonly contextPolicies?: readonly TRuntimeContextPolicy[];
  readonly ok: boolean;
  readonly pid: number;
  readonly version: string;
  readonly engine: string;
  readonly httpAddr: string | null;
  readonly internalAddr: string | null;
  readonly dataDir: string | null;
  readonly platformDomain: string;
  readonly projectsDomain: string;
  readonly modules: readonly IRuntimeModuleSummary[];
  readonly routes: readonly IRuntimeRouteSummary[];
  readonly orchestrator: Record<string, unknown>;
  readonly engineStats: Record<string, unknown>;
  readonly sql: {
    readonly openDbs: number;
    readonly totalWrites: number;
    readonly totalGroups: number;
    readonly maxGroupSize: number;
    readonly totalReads: number;
  };
  readonly edgeCache: Record<string, unknown>;
  readonly backup?: Record<string, unknown> | null;
}

export interface IRuntimeHostOptions {
  readonly binaryPath?: string;
  readonly port?: number;
  readonly internalPort?: number;
  readonly host?: string;
  readonly dataDir?: string;
  readonly sqlDir?: string;
  readonly storageDir?: string;
  readonly syncMode?: 'fullfsync' | 'full' | 'normal';
  readonly platformDomain?: string;
  readonly projectsDomain?: string;
  readonly workers?: number;
  readonly mock?: boolean;
  readonly disableRateLimit?: boolean;
  readonly disableEdgeCache?: boolean;
  readonly role?: 'primary' | 'replica';
  readonly controlToken?: string;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly onStderr?: (line: string) => void;
}

/** Handle to a running `mosetta-rt` native process managed strictly over the Control Plane API. */
export interface IRuntimeHostHandle extends AsyncDisposable {
  readonly url: string;
  readonly internalUrl: string;
  readonly pid: number;
  readonly dataDir: string;
  readonly engine: string;
  deployModule(spec: IRuntimeModuleDeploy): Promise<IRuntimeModuleDeployResult>;
  evictModule(spec: IRuntimeModuleEvict): Promise<IRuntimeModuleEvictResult>;
  registerRoute(route: IRuntimeRouteRegistration): Promise<{ readonly ok: boolean; readonly host: string }>;
  invalidateCache(spec?: IRuntimeCacheInvalidation): Promise<{ readonly ok: boolean; readonly scope: string }>;
  setSecret(secret: IRuntimeSecretInput): Promise<{ readonly ok: boolean }>;
  putObject(object: IRuntimeStoragePut): Promise<{ readonly ok: boolean; readonly size: number; readonly etag?: string }>;
  migrateSql(namespace: string, migrations: readonly IRuntimeSqlMigration[]): Promise<IRuntimeSqlMigrateResult>;
  health(): Promise<IRuntimeStatus>;
  logs(options?: IRuntimeLogsOptions): AsyncIterable<IRuntimeLogEntry>;
  close(): Promise<void>;
}
