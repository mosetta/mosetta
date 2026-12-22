import { AsyncLocalStorage } from 'node:async_hooks';
import { S3MediaStorageBackend } from '@mosetta/s3-media';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { HranaDatabaseRpc, HranaError, HranaNamespacePool, HranaShardRouter, HranaSqlDatabase, SqliteMigrationError } from '@mosetta/sqlite-http';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IManagedMediaProfile, ISqlDatabase } from '@mosetta/tenancy';
import { VpsConfigError } from './errors';
import { VpsEmbeddedSql } from './vpsEmbeddedSql';
import { optStr } from './vpsEnvConfig';
import type { IVpsEnv, IVpsNamespaceDatabasePool, IVpsResolvedConfig, IVpsRuntime } from './vpsEnvConfig';

export interface IVpsDatabaseRegistryOptions {
  readonly config: IVpsResolvedConfig;
  readonly runtime: Pick<IVpsRuntime, 'embeddedSql' | 'registryDb' | 'registryRpc' | 'appDbPool' | 'internalDbPool' | 'now'>;
  readonly mediaProfile: IManagedMediaProfile | null;
  readonly baseFetch: typeof fetch;
  readonly now: () => number;
}

interface ISqldConfig {
  readonly url?: string;
  readonly primaryUrl?: string;
  readonly namespaceUrl?: string;
  readonly namespaceMode: 'header' | 'subdomain' | 'path';
  readonly token?: string;
  readonly adminUrl?: string;
  readonly adminToken?: string;
  readonly shardRouter: HranaShardRouter | null;
}

function resolveSqldConfig(env: IVpsEnv): ISqldConfig {
  const url = optStr(env.SQLD_URL);
  const primaryUrl = optStr(env.SQLD_PRIMARY_URL);
  const namespaceUrl = optStr(env.SQLD_NAMESPACE_URL);
  return {
    url,
    primaryUrl,
    namespaceUrl: namespaceUrl ?? url,
    namespaceMode: env.SQLD_NAMESPACE_MODE ?? (namespaceUrl ? 'path' : 'header'),
    token: optStr(env.SQLD_AUTH_TOKEN),
    adminUrl: optStr(env.SQLD_ADMIN_URL),
    adminToken: optStr(env.SQLD_ADMIN_AUTH_TOKEN),
    shardRouter: HranaShardRouter.parse(env.SQLD_SHARDS),
  };
}

function embeddedBackend({ runtime, config }: IVpsDatabaseRegistryOptions, sqld: ISqldConfig): VpsEmbeddedSql | undefined {
  const { embeddedSql } = runtime;
  if (!embeddedSql) return undefined;
  const expected = embeddedSql.role === 'primary' ? 'primary' : 'worker';
  if (config.env.MOSETTA_CLUSTER_ROLE !== expected || !sqld.adminUrl
    || !optStr(config.env.SQLD_NAMESPACE_URL) || sqld.shardRouter || sqld.namespaceMode !== 'header') {
    throw new VpsConfigError('Embedded SQL requires a matching role, namespace header and admin endpoints without shards');
  }
  return new VpsEmbeddedSql(embeddedSql);
}

function createNamespacePool(
  sqld: ISqldConfig,
  namespacePrefix: string,
  options: { baseFetch: typeof fetch; local?: VpsEmbeddedSql },
): IVpsNamespaceDatabasePool | null {
  const { baseFetch, local } = options;
  if (!sqld.url && !sqld.namespaceUrl && !sqld.shardRouter) return null;
  const pool = new HranaNamespacePool({
    baseUrl: sqld.url,
    namespaceBaseUrl: sqld.namespaceUrl,
    shardRouter: sqld.shardRouter ?? undefined,
    authToken: sqld.token,
    namespaceMode: sqld.namespaceMode,
    namespacePrefix,
    adminUrl: sqld.adminUrl,
    adminAuthToken: sqld.adminToken,
    fetchImpl: baseFetch,
  });
  if (!local) return pool;
  // Only the primary owns tenant connections. Replica hosts keep using the
  // protected primary Hrana endpoint so a retired namespace cannot stay open locally.
  return {
    rpcFor: projectId => local.open(pool.namespaceFor(projectId)),
    ensureRpcFor: async projectId => {
      const { namespace } = await pool.provision(projectId);
      return local.open(namespace);
    },
    deleteNamespace: projectId => pool.deleteNamespace(projectId),
  };
}

function createMediaBackend(options: IVpsDatabaseRegistryOptions): S3MediaStorageBackend | null {
  if (!options.mediaProfile) return null;
  const { config, runtime, baseFetch } = options;
  return new S3MediaStorageBackend({
    profile: options.mediaProfile,
    internalEndpoint: optStr(config.s3InternalEndpoint),
    presignEndpoint: optStr(config.s3PublicEndpoint),
    region: config.s3Region,
    credentials: config.s3Credentials ?? undefined,
    allowInsecureEndpoints: config.allowInsecure,
    fetch: baseFetch,
    now: runtime.now,
  });
}

const NAMESPACE_READY_RETRY_MS = [100, 250, 500, 1000, 1500];

function isNamespaceNotReadyError(error: unknown): boolean {
  const cause = error instanceof SqliteMigrationError ? error.parentError : error;
  return cause instanceof HranaError
    && cause.status === 404
    && /\bnamespace(?: `[^`]+`)? doesn't exist\b/i.test(cause.message);
}

async function runWhenNamespaceIsReady<T>(operation: () => Promise<T>): Promise<T> {
  // sqld can acknowledge provisioning before the namespace is available to pipeline requests,
  // including when a worker replica receives the first read or write right after primary creation.
  for (const delay of NAMESPACE_READY_RETRY_MS) {
    try {
      return await operation();
    } catch (error) {
      if (!isNamespaceNotReadyError(error)) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }
  return operation();
}

function lazyRpcFor(pool: IVpsNamespaceDatabasePool | null, projectId: string): IDatabaseRpc | null {
  if (!pool) return null;
  if (typeof pool.ensureRpcFor !== 'function') return pool.rpcFor(projectId);
  const ensure = (): Promise<IDatabaseRpc> => pool.ensureRpcFor!(projectId);
  const retryReadiness = pool instanceof HranaNamespacePool;
  async function invoke<T>(call: (rpc: IDatabaseRpc) => Promise<T>): Promise<T> {
    const rpc = await ensure();
    return retryReadiness ? runWhenNamespaceIsReady(() => call(rpc)) : call(rpc);
  }
  return {
    query: (sql, params) => invoke((rpc) => rpc.query(sql, params)),
    batch: (statements) => invoke((rpc) => rpc.batch(statements)),
    migrate: (migrations) => invoke((rpc) => rpc.migrate(migrations)),
  };
}

/** Builds a portable database grant bound to the VPS `DatabaseCapability` host export. */
export function vpsDatabaseGrant(projectId: string, ctx?: IHostContext): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as
    ((options: { readonly props: { readonly project: string } }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}

/**
 * Owns VPS registry SQL connections, per-project Hrana namespace pools, S3 media backend,
 * and cached `platform` project ID discovery.
 */
export class VpsDatabaseRegistry {
  /** Local (or replica) registry SQL handle used for low-latency public site routing. */
  readonly registryDb: ISqlDatabase | null;

  /** Strongly-consistent primary registry SQL handle used for auth, revocations, and control-plane mutations. */
  readonly strongRegistryDb: ISqlDatabase | null;

  // Only the internal catalogue GET path may reuse a read lease. A child task that
  // outlives its caller must never retain the connection or pass it to a later request.
  private readonly resourceScope = new AsyncLocalStorage<{ current?: ISqlDatabase }>();

  readonly indexDatabase = (): ISqlDatabase | undefined => this.resourceScope.getStore()?.current;

  readonly withResourceDatabase?: <T>(work: (db: ISqlDatabase) => Promise<T>, signal?: AbortSignal) => Promise<T>;

  readonly registryRpc: IDatabaseRpc | null;

  /** Coalesce probes so a disconnected primary cannot exhaust the replica's query slots. */
  readonly sqlHealth?: () => Promise<{ role: 'primary' | 'replica'; local: boolean; primary: boolean }>;

  readonly appDbPool: IVpsNamespaceDatabasePool | null;

  readonly internalDbPool: IVpsNamespaceDatabasePool | null;

  readonly s3MediaBackend: S3MediaStorageBackend | null;

  private readonly explicitCabinetProject: string | undefined;

  private readonly now: () => number;

  private discoveredCabinetId: { readonly value: string | null; readonly at: number } | null = null;

  constructor(options: IVpsDatabaseRegistryOptions) {
    const { config, runtime, baseFetch, now } = options;
    const sqld = resolveSqldConfig(config.env);
    const sql = embeddedBackend(options, sqld);
    if (sql) {
      const strong = sql.open('default', true);
      this.registryDb = sql.open('default').database;
      this.strongRegistryDb = strong.database;
      this.registryRpc = strong;
      const role = runtime.embeddedSql!.role;
      if (role === 'primary') {
        this.withResourceDatabase = (work, signal) => sql.withResourceDatabase(strong.database, async database => {
          const scope = { current: database === strong.database ? undefined : database };
          try {
            return await this.resourceScope.run(scope, work, database);
          } finally {
            scope.current = undefined;
          }
        }, signal);
      }
      const probe = (db: ISqlDatabase) => db.prepare('select 1 as alive').first<{ alive: number }>()
        .then(row => row?.alive === 1, () => false);
      const health = async () => {
        const local = probe(this.registryDb!);
        const primary = role === 'primary' ? local : probe(this.strongRegistryDb!);
        return { role, local: await local, primary: await primary };
      };
      let active: ReturnType<typeof health> | undefined;
      this.sqlHealth = () => active ??= health().finally(() => {
        active = undefined;
      });
    } else {
      this.registryDb = runtime.registryDb
        ?? (sqld.url ? new HranaSqlDatabase({ url: sqld.url, authToken: sqld.token, fetchImpl: baseFetch }) : null);
      this.strongRegistryDb = runtime.registryDb
        ?? (sqld.primaryUrl && sqld.primaryUrl !== sqld.url
          ? new HranaSqlDatabase({ url: sqld.primaryUrl, authToken: sqld.token, fetchImpl: baseFetch })
          : this.registryDb);
      const rpcUrl = sqld.primaryUrl ?? sqld.url;
      this.registryRpc = runtime.registryRpc
        ?? (rpcUrl ? new HranaDatabaseRpc({ url: rpcUrl, authToken: sqld.token, fetchImpl: baseFetch }) : null);
    }
    const pools = { baseFetch, local: config.env.MOSETTA_CLUSTER_ROLE === 'primary' ? sql : undefined };
    this.appDbPool = runtime.appDbPool ?? createNamespacePool(sqld, 'app-', pools);
    this.internalDbPool = runtime.internalDbPool ?? createNamespacePool(sqld, 'internal-', pools);
    this.s3MediaBackend = createMediaBackend(options);
    this.explicitCabinetProject = optStr(config.env.CABINET_PROJECT);
    this.now = now;
  }

  readonly openAppDatabase = (projectId: string): IDatabaseRpc | null => lazyRpcFor(this.appDbPool, projectId);

  readonly openInternalDatabase = (projectId: string): IDatabaseRpc | null => lazyRpcFor(this.internalDbPool, projectId);

  readonly destroyProjectDatabases = async (projectId: string): Promise<void> => {
    // Never allow lossy namespace normalization to alias a different project's database.
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectId)) throw new VpsConfigError('Non-canonical project ID');
    if (!this.internalDbPool?.deleteNamespace || !this.appDbPool?.deleteNamespace) {
      throw new VpsConfigError('Project namespace deletion is unavailable');
    }
    await this.internalDbPool.deleteNamespace(projectId);
    await this.appDbPool.deleteNamespace(projectId);
  };

  readonly currentCabinetProjectIdSync = (): string | undefined => this.explicitCabinetProject
    || this.discoveredCabinetId?.value
    || undefined;

  async resolveCabinetProjectId(): Promise<string | undefined> {
    if (this.explicitCabinetProject) return this.explicitCabinetProject;
    if (!this.registryDb) return undefined;
    const at = this.now();
    if (this.discoveredCabinetId && at - this.discoveredCabinetId.at < 10_000) {
      return this.discoveredCabinetId.value ?? undefined;
    }
    try {
      const found = await new SqlRegistry(this.registryDb).bySubdomain('platform');
      const id = found?.status === 'active' && found.ready === true ? found.id : null;
      this.discoveredCabinetId = { value: id, at };
      return id ?? undefined;
    } catch {
      // fallback: transient registry lookup failure defers cabinet discovery
      return undefined;
    }
  }
}
