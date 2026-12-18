// Per-project Hrana client cache and optional sqld namespace provisioner (zero node:* imports).
import { Errors } from '@mosetta/core';
import { HranaError, SqliteValidationError } from './errors';
import { HranaDatabaseRpc } from './hranaDatabase';
import type { HranaSqlDatabase } from './hranaDatabase';
import { HranaUrlBuilder } from './hranaProtocol';
import type {
  IHranaClientConfig,
  IHranaNamespacePoolConfig,
  IHranaNamespaceProvisionResult,
} from './hranaProtocol';

/**
 * Per-project Hrana client cache and optional `sqld` namespace provisioner.
 * Maps Mosetta project IDs to isolated `sqld` namespaces with idempotent provisioning.
 */
export class HranaNamespacePool {
  private readonly rpcs = new Map<string, HranaDatabaseRpc>();

  private readonly provisioned = new Set<string>();

  private readonly inflightProvisions = new Map<string, Promise<IHranaNamespaceProvisionResult>>();

  private readonly fetchImpl: typeof fetch;

  private readonly fallbackBaseUrl?: string;

  constructor(private readonly config: IHranaNamespacePoolConfig) {
    const fallbackBaseUrl = config.namespaceBaseUrl?.trim() || config.baseUrl?.trim();
    if (!fallbackBaseUrl && !config.urlForNamespace && !config.shardRouter) {
      throw new SqliteValidationError(
        'HranaNamespacePool requires baseUrl, namespaceBaseUrl, urlForNamespace, or shardRouter',
        { field: 'baseUrl' },
      );
    }
    this.fallbackBaseUrl = fallbackBaseUrl || undefined;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private static normalizeNamespaceName(projectId: string, prefix: string): string {
    const raw = `${prefix}${projectId}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!raw) {
      throw new SqliteValidationError(
        `Cannot derive a valid sqld namespace from project id: ${JSON.stringify(projectId)}`,
        { field: 'projectId' },
      );
    }
    return raw;
  }

  namespaceFor(projectId: string): string {
    return HranaNamespacePool.normalizeNamespaceName(projectId, this.config.namespacePrefix ?? '');
  }

  private adminTarget(projectId: string) {
    const namespace = this.namespaceFor(projectId);
    const shard = this.config.shardRouter?.shardFor(projectId);
    const adminUrl = shard?.adminUrl ?? this.config.adminUrl;
    const adminToken = shard?.adminAuthToken ?? this.config.adminAuthToken;
    if (!adminUrl) {
      throw new SqliteValidationError(
        'Cannot manage namespace: adminUrl is not configured on HranaNamespacePool',
        { field: 'adminUrl' },
      );
    }
    const provisionKey = shard ? `${shard.id}:${namespace}` : namespace;
    return { namespace, provisionKey, adminUrl, adminToken };
  }

  /**
   * Provisions the namespace for `projectId` via `sqld` admin API
   * (`POST /v1/namespaces/<ns>/create`), treating 409 / already-exists as idempotent success.
   */
  async provision(projectId: string): Promise<IHranaNamespaceProvisionResult> {
    const target = this.adminTarget(projectId);
    const { namespace, provisionKey } = target;
    if (this.provisioned.has(provisionKey)) {
      return { namespace, created: false };
    }
    const existing = this.inflightProvisions.get(provisionKey);
    if (existing) return existing;

    const promise = this.requestProvision(target);
    this.inflightProvisions.set(provisionKey, promise);
    try {
      return await promise;
    } finally {
      this.inflightProvisions.delete(provisionKey);
    }
  }

  /** Drop a retired project's namespace on the same shard used for provisioning. */
  async deleteNamespace(projectId: string): Promise<void> {
    const { namespace, provisionKey, adminUrl, adminToken } = this.adminTarget(projectId);
    const pending = this.inflightProvisions.get(provisionKey);
    if (pending) await pending;
    const url = `${HranaUrlBuilder.normalizeHttpBaseUrl(adminUrl)}/v1/namespaces/${encodeURIComponent(namespace)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'DELETE',
        redirect: 'error',
        headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
      });
      await response.text();
    } catch (error) {
      throw new HranaError(`Failed to delete sqld namespace "${namespace}"`, { retryable: true, parentError: Errors.toError(error) });
    } finally {
      // The server might have committed the delete even if the response was lost.
      this.provisioned.delete(provisionKey);
      this.rpcs.delete(namespace);
    }
    if (!response.ok && response.status !== 404) {
      throw new HranaError(`Failed to delete sqld namespace "${namespace}" (HTTP ${response.status})`, { status: response.status });
    }
  }

  rpcFor(projectId: string): HranaDatabaseRpc {
    const namespace = this.namespaceFor(projectId);
    let rpc = this.rpcs.get(namespace);
    if (!rpc) {
      rpc = new HranaDatabaseRpc(this.clientConfigFor(projectId, namespace));
      this.rpcs.set(namespace, rpc);
    }
    return rpc;
  }

  sqlFor(projectId: string): HranaSqlDatabase {
    return this.rpcFor(projectId).asSqlDatabase();
  }

  async ensureRpcFor(projectId: string): Promise<HranaDatabaseRpc> {
    const shard = this.config.shardRouter?.shardFor(projectId);
    if (shard?.adminUrl ?? this.config.adminUrl) {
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

  private clientConfigFor(projectId: string, namespace: string): IHranaClientConfig {
    const shard = this.config.shardRouter?.shardFor(projectId);
    const authToken = this.config.authTokenForNamespace
      ? this.config.authTokenForNamespace(namespace)
      : (shard?.authToken ?? this.config.authToken);

    if (shard) {
      return {
        url: shard.namespaceUrl ?? shard.url,
        namespace,
        namespaceMode: shard.namespaceMode ?? this.config.namespaceMode ?? 'header',
        namespaceHeader: this.config.namespaceHeader,
        authToken,
        headers: this.config.headers,
        foreignKeys: this.config.foreignKeys,
        fetchImpl: this.fetchImpl,
      };
    }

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
      url: this.fallbackBaseUrl ?? '',
      namespace,
      namespaceMode: this.config.namespaceMode ?? 'header',
      namespaceHeader: this.config.namespaceHeader,
      authToken,
      headers: this.config.headers,
      foreignKeys: this.config.foreignKeys,
      fetchImpl: this.fetchImpl,
    };
  }

  private async requestProvision(options: {
    readonly adminUrl: string;
    readonly namespace: string;
    readonly provisionKey: string;
    readonly adminToken?: string;
  }): Promise<IHranaNamespaceProvisionResult> {
    const { adminUrl, namespace, provisionKey, adminToken } = options;
    const adminBase = HranaUrlBuilder.normalizeHttpBaseUrl(adminUrl);
    const url = `${adminBase}/v1/namespaces/${encodeURIComponent(namespace)}/create`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (adminToken) {
      headers.authorization = `Bearer ${adminToken}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'POST', headers, body: '{}' });
    } catch (error) {
      const parentError = Errors.toError(error);
      throw new HranaError(
        `Failed to provision sqld namespace "${namespace}": ${parentError.message}`,
        { retryable: true, parentError },
      );
    }

    if (response.ok) {
      this.provisioned.add(provisionKey);
      return { namespace, created: true };
    }
    const detail = (await response.text()).trim();
    if (response.status === 409 || /already\s+exists/i.test(detail)) {
      this.provisioned.add(provisionKey);
      return { namespace, created: false };
    }
    throw new HranaError(
      `Failed to provision sqld namespace "${namespace}" (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      { status: response.status },
    );
  }
}
