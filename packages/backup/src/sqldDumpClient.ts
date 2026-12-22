import { Errors } from '@mosetta/core';
import { HranaNamespacePool, HranaPipelineClient, HranaShardRouter, HranaSqlDatabase, HranaUrlBuilder } from '@mosetta/sqlite-http';
import { BackupConfigError, BackupIntegrityError, BackupTransportError } from './errors';

export interface ISqldDumpClientConfig {
  /** Base URL for the primary/default sqld namespace (e.g. `http://sqld:8080`). */
  readonly url: string;
  /** Optional base URL for tenant namespaces (e.g. `http://caddy:8082` in `path` mode). */
  readonly namespaceUrl?: string;
  readonly shardRouter?: HranaShardRouter | null;
  readonly namespaceMode?: 'header' | 'subdomain' | 'path';
  /** Optional sqld admin URL (e.g. `http://sqld:8081`) for creating namespaces during restore. */
  readonly adminUrl?: string;
  readonly authToken?: string;
  readonly adminAuthToken?: string;
  readonly fetch?: typeof fetch;
}

export interface IProjectRowSummary {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string;
  readonly palettes: readonly string[];
}

const DECODER = new TextDecoder();

function missingNamespace(body: string, namespace: string): boolean {
  try {
    const payload = JSON.parse(body) as { error?: string };
    return payload?.error === `Namespace \`${namespace}\` doesn't exist`;
  } catch {
    // safe: an unrecognized response cannot authorize omission from a snapshot
    return false;
  }
}

/**
 * Consistent HTTP dump, restore, integrity-check, and project discovery client for `sqld`.
 */
export class SqldDumpClient {
  private readonly baseUrl: string;

  private readonly namespaceUrl: string;

  private readonly namespaceMode: 'header' | 'subdomain' | 'path';

  private readonly adminUrl?: string;

  private readonly authToken?: string;

  private readonly adminAuthToken?: string;

  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: ISqldDumpClientConfig) {
    if (!config.url?.trim()) {
      throw new BackupConfigError('SqldDumpClient requires a non-empty sqld url');
    }
    this.baseUrl = HranaUrlBuilder.normalizeHttpBaseUrl(config.url);
    this.namespaceUrl = HranaUrlBuilder.normalizeHttpBaseUrl(config.namespaceUrl?.trim() || config.url);
    this.namespaceMode = config.namespaceMode ?? (config.namespaceUrl ? 'path' : 'header');
    this.adminUrl = config.adminUrl?.trim() ? HranaUrlBuilder.normalizeHttpBaseUrl(config.adminUrl) : undefined;
    this.authToken = config.authToken?.trim() || undefined;
    this.adminAuthToken = config.adminAuthToken?.trim() || undefined;
    this.fetchImpl = (config.fetch ?? fetch).bind(globalThis);
  }

  registryDatabase(): HranaSqlDatabase {
    return new HranaSqlDatabase({
      url: this.baseUrl,
      authToken: this.authToken,
      fetchImpl: this.fetchImpl,
    });
  }

  /** Reads project IDs and metadata from the `default` registry namespace. */
  async listProjects(): Promise<IProjectRowSummary[]> {
    const db = this.registryDatabase();
    const { results } = await db
      .prepare('SELECT id, subdomain, COALESCE(namespace, subdomain) AS namespace FROM projects ORDER BY id')
      .all<{ id: string; subdomain: string; namespace: string }>();

    const paletteRows = await db
      .prepare('SELECT project_id, brand FROM palette_attachments ORDER BY brand')
      .all<{ project_id: string; brand: string }>()
      .catch(() => ({ results: [] as { project_id: string; brand: string }[] }));

    const palettesByProject = new Map<string, string[]>();
    for (const row of paletteRows.results) {
      const list = palettesByProject.get(row.project_id) ?? [];
      list.push(row.brand);
      palettesByProject.set(row.project_id, list);
    }

    return results.map((row) => ({
      id: row.id,
      subdomain: row.subdomain,
      namespace: row.namespace,
      palettes: palettesByProject.get(row.id) ?? [],
    }));
  }

  /** Fetches a consistent SQL dump (`GET /dump`) for `default` or a tenant namespace; returns `null` if 404. */
  async dumpNamespace(namespace: string): Promise<Uint8Array | null> {
    const shard = this.forShard(namespace);
    if (shard) return shard.dumpNamespace(namespace);
    const { url, headers } = this.dumpRequestFor(namespace);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: 'GET', headers });
    } catch (caught) {
      throw new BackupTransportError(`Failed to dump sqld namespace "${namespace}": ${Errors.toError(caught).message}`, {
        parentError: Errors.toError(caught),
      });
    }
    if (res.status === 404) {
      const detail = await res.text();
      // sqld identifies the missing namespace in its JSON response. A proxy 404 can hide an entire shard.
      if (namespace !== 'default' && missingNamespace(detail, namespace)) return null;
      throw new BackupTransportError(`sqld did not confirm the requested namespace "${namespace}" was absent (HTTP 404)`, { status: 404 });
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      throw new BackupTransportError(`sqld /dump for "${namespace}" returned HTTP ${res.status}: ${detail}`, {
        status: res.status,
      });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = DECODER.decode(bytes);
    if (!text.trim()) {
      throw new BackupIntegrityError(`sqld /dump for "${namespace}" returned an empty script`);
    }
    return bytes;
  }

  /** Provisions the namespace (when non-default & adminUrl is set), restores SQL dump, and runs `PRAGMA integrity_check`. */
  async restoreNamespace(namespace: string, sqlBytes: Uint8Array): Promise<void> {
    const shard = this.forShard(namespace);
    if (shard) return shard.restoreNamespace(namespace, sqlBytes);
    if (namespace !== 'default' && this.adminUrl) {
      const pool = new HranaNamespacePool({
        baseUrl: this.baseUrl,
        namespaceBaseUrl: this.namespaceUrl,
        namespaceMode: this.namespaceMode,
        adminUrl: this.adminUrl,
        authToken: this.authToken,
        adminAuthToken: this.adminAuthToken,
        fetchImpl: this.fetchImpl,
      });
      await pool.provision(namespace);
    }

    const client = new HranaPipelineClient({
      url: namespace === 'default' ? this.baseUrl : this.namespaceUrl,
      namespace: namespace === 'default' ? undefined : namespace,
      namespaceMode: this.namespaceMode,
      authToken: this.authToken,
      foreignKeys: false,
      fetchImpl: this.fetchImpl,
    });

    // Embedded-SQL hosts may initialize readiness tables and triggers (such as
    // `vps_binding_clock_INSERT`) on a fresh database before `restore` runs.
    // Drop pre-existing triggers before replaying the dump so they cannot fire
    // mid-restore and collide with dumped rows; the dump recreates all triggers.
    const preTriggers = await client
      .executeOne('SELECT name FROM sqlite_master WHERE type = \'trigger\'', [])
      .catch(() => ({ rows: [] as unknown[][] }));
    for (const row of preTriggers.rows) {
      const triggerName = typeof row[0] === 'string' ? row[0] : '';
      if (!triggerName) continue;
      await client.executeOne(`DROP TRIGGER IF EXISTS "${triggerName.replace(/"/g, '""')}"`, []);
    }

    const sql = DECODER.decode(sqlBytes);
    await client.executeSequence(sql);

    const check = await client.executeOne('PRAGMA integrity_check', []);
    const firstVal = check.rows[0]?.[0];
    if (firstVal !== 'ok') {
      throw new BackupIntegrityError(`SQLite integrity_check failed after restoring "${namespace}": ${String(firstVal)}`);
    }
  }

  private forShard(namespace: string): SqldDumpClient | null {
    const projectId = /^(?:app|internal)-(.+)$/.exec(namespace)?.[1];
    const shard = projectId ? this.config.shardRouter?.shardFor(projectId) : undefined;
    if (!shard) return null;
    return new SqldDumpClient({
      url: shard.url, namespaceUrl: shard.namespaceUrl ?? shard.url, namespaceMode: shard.namespaceMode ?? this.namespaceMode,
      adminUrl: shard.adminUrl ?? this.adminUrl, authToken: shard.authToken ?? this.authToken,
      adminAuthToken: shard.adminAuthToken ?? this.adminAuthToken, fetch: this.fetchImpl,
    });
  }

  private dumpRequestFor(namespace: string): { readonly url: string; readonly headers: Record<string, string> } {
    const headers: Record<string, string> = {};
    if (this.authToken) headers.authorization = `Bearer ${this.authToken}`;
    if (namespace === 'default') {
      return { url: `${this.baseUrl}/dump`, headers };
    }
    if (this.namespaceMode === 'path') {
      return { url: `${this.namespaceUrl}/ns/${encodeURIComponent(namespace)}/dump`, headers };
    }
    if (this.namespaceMode === 'subdomain') {
      const parsed = new URL(this.namespaceUrl);
      parsed.hostname = `${namespace}.${parsed.hostname}`;
      parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/dump`;
      return { url: parsed.toString(), headers };
    }
    headers['x-namespace'] = namespace;
    return { url: `${this.namespaceUrl}/dump`, headers };
  }
}
