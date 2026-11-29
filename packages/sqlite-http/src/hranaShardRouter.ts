import { SqliteValidationError } from './errors';
import { HranaUrlBuilder } from './hranaProtocol';

export interface IHranaShardEndpoint {
  /** Stable shard identifier (e.g. `shard-0`, `vps-1`). */
  readonly id: string;
  /** Hrana HTTP base URL (or namespace router URL) for this shard. */
  readonly url: string;
  /** Optional separate base URL for namespace-routed requests (defaults to `url`). */
  readonly namespaceUrl?: string;
  /** Namespace routing mode for this shard (defaults to pool's `namespaceMode`). */
  readonly namespaceMode?: 'header' | 'subdomain' | 'path';
  /** Optional sqld admin API URL for namespace provisioning on this shard. */
  readonly adminUrl?: string;
  /** Optional Bearer token for Hrana requests on this shard. */
  readonly authToken?: string;
  /** Optional Bearer token for the shard's admin API. */
  readonly adminAuthToken?: string;
}

export interface IHranaShardRouterOptions {
  readonly shards: readonly IHranaShardEndpoint[];
  /** Optional explicit mapping from project ID to shard ID (overrides consistent hashing). */
  readonly overrides?: Readonly<Record<string, string>>;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic multi-shard router for `sqld` per-project namespaces.
 * Supports explicit project-to-shard pinning and deterministic FNV-1a distribution across shards.
 */
export class HranaShardRouter {
  readonly shards: readonly IHranaShardEndpoint[];

  private readonly byId = new Map<string, IHranaShardEndpoint>();

  private readonly overrides: Readonly<Record<string, string>>;

  constructor(options: IHranaShardRouterOptions) {
    if (!options.shards.length) {
      throw new SqliteValidationError('HranaShardRouter requires at least one shard', { field: 'shards' });
    }
    const normalized: IHranaShardEndpoint[] = [];
    for (const shard of options.shards) {
      const id = shard.id.trim();
      const url = HranaUrlBuilder.normalizeHttpBaseUrl(shard.url);
      if (!id) throw new SqliteValidationError('Shard id must be non-empty', { field: 'shards' });
      if (!url) throw new SqliteValidationError(`Shard "${id}" url must be non-empty`, { field: 'shards' });
      if (this.byId.has(id)) {
        throw new SqliteValidationError(`Duplicate shard id "${id}"`, { field: 'shards' });
      }
      const entry: IHranaShardEndpoint = {
        ...shard,
        id,
        url,
        ...(shard.namespaceUrl ? { namespaceUrl: HranaUrlBuilder.normalizeHttpBaseUrl(shard.namespaceUrl) } : {}),
        ...(shard.adminUrl ? { adminUrl: HranaUrlBuilder.normalizeHttpBaseUrl(shard.adminUrl) } : {}),
      };
      this.byId.set(id, entry);
      normalized.push(entry);
    }
    this.shards = normalized;
    this.overrides = options.overrides ?? {};
  }

  /**
   * Parses `SQLD_SHARDS` env value: either a JSON array of `IHranaShardEndpoint` objects
   * or a comma-separated list of `url` / `url|adminUrl` pairs.
   */
  static parse(raw: string | undefined): HranaShardRouter | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        throw new SqliteValidationError('SQLD_SHARDS must be valid JSON array', {
          field: 'SQLD_SHARDS',
          parentError: error instanceof Error ? error : undefined,
        });
      }
      if (!Array.isArray(parsed)) {
        throw new SqliteValidationError('SQLD_SHARDS JSON must be an array', { field: 'SQLD_SHARDS' });
      }
      return new HranaShardRouter({ shards: parsed as IHranaShardEndpoint[] });
    }
    const shards: IHranaShardEndpoint[] = trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry, idx) => {
        const [url, adminUrl] = entry.split('|').map((p) => p.trim());
        return { id: `shard-${idx}`, url, ...(adminUrl ? { adminUrl } : {}) };
      });
    return shards.length > 0 ? new HranaShardRouter({ shards }) : null;
  }

  shardFor(projectId: string): IHranaShardEndpoint {
    const pinnedId = this.overrides[projectId];
    if (pinnedId) {
      const pinned = this.byId.get(pinnedId);
      if (pinned) return pinned;
    }
    if (this.shards.length === 1) return this.shards[0];
    const index = fnv1a32(projectId) % this.shards.length;
    return this.shards[index];
  }
}
