import { AppError } from '@mosetta/core';
import { mergeTileHosts } from '@mosetta/core/internal';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IPermissionDefinition } from '@mosetta/content/access';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { ProjectLookupCoalescer } from '@mosetta/tenancy';
import { HostPlatformValidationError } from '../errors';
import { allowedPalettesOf, readStoreCatalog } from '../palettes/storeCatalogReader';
import type { IStoreIndexCacheEntry } from '../palettes/storeCatalogReader';

export interface IPermissionCatalogueSnapshot {
  readonly entries: readonly IPermissionDefinition[];
  readonly checkedAtMs: number;
  /** null: the catalogue itself retains no cache; its consumer still bounds its own decision. */
  readonly expiresAtMs: number | null;
}

/** An unreadable catalogue cannot turn an existing role into a different set of capabilities. */
export class ProjectPermissionsUnavailable extends AppError {
  constructor() {
    super({ appErrorType: 'PERMISSIONS_UNAVAILABLE', message: 'The current project permission catalogue is unavailable. Try again.' });
  }

  response(): Response {
    return Response.json({ error: { code: 'PERMISSIONS_UNAVAILABLE', message: this.message } }, {
      status: 503, headers: { 'cache-control': 'no-store' },
    });
  }
}

/** The same merged, current catalogue feeds role editing and every expansion of stored roles. */
export class ProjectPermissionCatalogues {
  private readonly kept = new Map<string, { at: number; entries: readonly IPermissionDefinition[] }>();

  private readonly indexCache = new Map<string, IStoreIndexCacheEntry>();

  private readonly manifestCache = new Map<string, readonly ITileDescriptorLike[]>();

  private readonly coalescer = new ProjectLookupCoalescer();

  private readonly warmKeys = new Set<string>();

  constructor(
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new HostPlatformValidationError('Permission catalogue TTL must be a non-negative integer');
  }

  async read(providers: readonly IStoreConnector[], disabled: readonly string[] = []): Promise<IPermissionDefinition[]> {
    return (await this.snapshot(providers, disabled)).entries.map((entry) => ({ ...entry }));
  }

  private result(held: { at: number; entries: readonly IPermissionDefinition[] }): IPermissionCatalogueSnapshot {
    return { entries: held.entries.map((entry) => ({ ...entry })), checkedAtMs: held.at, expiresAtMs: this.ttlMs > 0 ? held.at + this.ttlMs : null };
  }

  private async fetchEntries(sources: readonly IStoreConnector[], disabled: readonly string[], onIndex?: (status: number) => void): Promise<readonly IPermissionDefinition[]> {
    const hosts = tileHostsOf(sources);
    if (!hosts.length) throw new ProjectPermissionsUnavailable();
    const stores = new StoreConnectors(sources, this.fetchImpl);
    const parts = await Promise.all(hosts.map(async (host, index) => {
      const read = async (kind: 'public-code' | 'private-code'): Promise<ITileDescriptorLike[]> => {
        const store = stores.pickIn(host, kind, 'conditionalGet') ?? stores.pickIn(host, kind, 'get');
        if (!store && kind === 'private-code') return [];
        if (!store) throw new ProjectPermissionsUnavailable();
        const list = await readStoreCatalog(store, {
          onIndex,
          allowedPalettes: allowedPalettesOf(sources, host, kind),
          neededVersions: new Map(),
          allowMissing: index > 0 || kind === 'private-code',
          ...(this.ttlMs > 0 ? { indexCache: this.indexCache, manifestCache: this.manifestCache } : {}),
        });
        if (!list) throw new ProjectPermissionsUnavailable();
        return list;
      };
      const [publicSide, privateSide] = await Promise.all([read('public-code'), read('private-code')]);
      return { key: host, public: publicSide, private: privateSide };
    }));
    return PermissionCatalogue.fromDescriptors(mergeTileHosts(parts).public.entities, disabled).entries();
  }

  async snapshot(
    ...args: [providers: readonly IStoreConnector[], disabled?: readonly string[], fresh?: boolean, onIndex?: (status: number) => void]
  ): Promise<IPermissionCatalogueSnapshot> {
    const [providers, disabled = [], fresh = false, onIndex] = args;
    const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
    const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
    const started = this.now();
    const kept = this.kept.get(key);
    if (!fresh && kept && this.ttlMs > 0 && started >= kept.at && started - kept.at < this.ttlMs) return this.result(kept);
    // Discard an expired value before I/O. A failed refresh never serves the old definitions.
    this.kept.delete(key);
    try {
      const load = async (): Promise<readonly IPermissionDefinition[]> => {
        const loaded = await this.fetchEntries(sources, disabled, onIndex);
        if (this.warmKeys.size >= 128 && !this.warmKeys.has(key)) this.warmKeys.delete(this.warmKeys.values().next().value!);
        this.warmKeys.add(key);
        return loaded;
      };
      const entries = this.warmKeys.has(key)
        ? await load()
        : await this.coalescer.run(key, load);
      if (this.ttlMs > 0) {
        if (this.kept.size >= 128) this.kept.delete(this.kept.keys().next().value!);
        this.kept.set(key, { at: started, entries });
      }
      return this.result({ at: started, entries });
    } catch {
      throw new ProjectPermissionsUnavailable();
    }
  }
}

export const projectPermissions = new ProjectPermissionCatalogues();
