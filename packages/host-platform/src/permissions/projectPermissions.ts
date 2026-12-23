import { AppError } from '@mosetta/core';
import { mergeTileHosts } from '@mosetta/core/internal';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IPermissionDefinition } from '@mosetta/content/access';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { ConnectorHandle, IStoreConnector } from '@mosetta/stores';
import { ProjectLookupCoalescer } from '@mosetta/tenancy';
import { HostPlatformValidationError } from '../errors';
import { allowedPalettesOf, mergeStoreManifests, readStoreManifests } from '../palettes/storeCatalogReader';
import type { IStoreIndexCacheEntry, IStoreManifestSet } from '../palettes/storeCatalogReader';

export type TPermissionIndexCheck = (items: readonly { provider: IStoreConnector; etag: string }[]) => Promise<boolean>;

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

interface ICompiledCatalogue {
  readonly inputs: readonly (symbol | null)[];
  readonly entries: readonly IPermissionDefinition[];
}

/** The same merged, current catalogue feeds role editing and every expansion of stored roles. */
export class ProjectPermissionCatalogues {
  private readonly kept = new Map<string, { at: number; entries: readonly IPermissionDefinition[] }>();

  // Cache only the identity of a manifest array. Eviction or replacement of
  // its bytes forces a new token without retaining the old descriptors here.
  private readonly manifestIds = new WeakMap<readonly ITileDescriptorLike[], symbol>();

  private readonly indexCache = new Map<string, IStoreIndexCacheEntry>();

  private readonly manifestCache = new Map<string, readonly ITileDescriptorLike[]>();

  private readonly coalescer = new ProjectLookupCoalescer();

  // The coalescer marker may retain the pure compilation, never a checked
  // timestamp. Concurrent refreshes must check their own inputs before reuse.
  private readonly warmKeys = new Map<string, ICompiledCatalogue | undefined>();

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

  protected validateIndexes?(items: readonly { provider: IStoreConnector; etag: string }[]): Promise<boolean>;

  private async validated(
    stores: readonly (ConnectorHandle | null)[], check: TPermissionIndexCheck,
  ): Promise<Map<IStoreConnector, IStoreIndexCacheEntry> | undefined> {
    if (!this.ttlMs) return undefined;
    const captured = new Map<IStoreConnector, IStoreIndexCacheEntry>();
    for (const store of stores) {
      if (!store) continue;
      const entry = this.indexCache.get(store.urlFor('index.json'));
      if (entry) captured.set(store.provider, entry);
    }
    if (!captured.size) return undefined;
    // Keep the captured object across the await. An overlapping refresh may replace the shared cache.
    const items = Array.from(captured, ([provider, { etag }]) => ({ provider, etag }));
    return await check(items) ? captured : undefined;
  }

  private manifestIdsOf(stores: readonly IStoreManifestSet<ITileDescriptorLike>[]): (symbol | null)[] {
    const ids: (symbol | null)[] = [];
    for (const store of stores) {
      for (const manifest of store.manifests) {
        let id = this.manifestIds.get(manifest);
        if (!id) {
          id = Symbol();
          this.manifestIds.set(manifest, id);
        }
        ids.push(id);
      }
      ids.push(null);
    }
    return ids;
  }

  private async fetchEntries(sources: readonly IStoreConnector[], disabled: readonly string[], options: {
    readonly onIndex?: (status: number, grouped?: boolean) => void;
    readonly check?: TPermissionIndexCheck;
    readonly key: string;
  }): Promise<readonly IPermissionDefinition[]> {
    const { onIndex, check = this.validateIndexes?.bind(this) } = options;
    const hosts = tileHostsOf(sources);
    if (!hosts.length) throw new ProjectPermissionsUnavailable();
    const stores = new StoreConnectors(sources, this.fetchImpl);
    const selected = hosts.map(host => {
      const pick = (kind: 'public-code' | 'private-code') => stores.pickIn(host, kind, 'conditionalGet') ?? stores.pickIn(host, kind, 'get');
      return { host, 'public-code': pick('public-code'), 'private-code': pick('private-code') };
    });
    const validated = check
      ? await this.validated(selected.flatMap(pair => [pair['public-code'], pair['private-code']]), check)
      : undefined;
    const parts = await Promise.all(selected.map(async (pair, index) => {
      const { host } = pair;
      const read = async (kind: 'public-code' | 'private-code'): Promise<IStoreManifestSet<ITileDescriptorLike>> => {
        const store = pair[kind];
        if (!store && kind === 'private-code') return { index: null, manifests: [] };
        if (!store) throw new ProjectPermissionsUnavailable();
        const validatedIndex = validated?.get(store.provider);
        if (validatedIndex) onIndex?.(304, true);
        const list = await readStoreManifests(store, {
          onIndex, validatedIndex,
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
    // A fresh check still reads every index and consults the manifest cache.
    // Only deterministic compilation for this exact provider key, store order
    // and set of immutable inputs is reusable. Roles and sessions stay live.
    const inputs = this.ttlMs ? this.manifestIdsOf(parts.flatMap(part => [part.public, part.private])) : [];
    const prior = this.warmKeys.get(options.key);
    if (prior && inputs.length === prior.inputs.length && inputs.every((id, i) => id === prior.inputs[i])) return prior.entries;
    const merged = mergeTileHosts(parts.map(part => ({
      key: part.key, public: mergeStoreManifests(part.public), private: mergeStoreManifests(part.private),
    })));
    const entries = PermissionCatalogue.fromDescriptors(merged.public.entities, disabled).entries();
    if (this.warmKeys.size >= 128 && !this.warmKeys.has(options.key)) this.warmKeys.delete(this.warmKeys.keys().next().value!);
    this.warmKeys.set(options.key, inputs.length && inputs.length <= 512 ? { inputs, entries } : undefined);
    return entries;
  }

  async snapshot(
    ...args: [providers: readonly IStoreConnector[], disabled?: readonly string[], fresh?: boolean, onIndex?: (status: number, grouped?: boolean) => void, check?: TPermissionIndexCheck]
  ): Promise<IPermissionCatalogueSnapshot> {
    const [providers, disabled = [], fresh = false, onIndex, check] = args;
    const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
    const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
    const started = this.now();
    const kept = this.kept.get(key);
    if (!fresh && kept && this.ttlMs > 0 && started >= kept.at && started - kept.at < this.ttlMs) return this.result(kept);
    // Discard an expired value before I/O. A failed refresh never serves the old definitions.
    this.kept.delete(key);
    try {
      const load = () => this.fetchEntries(sources, disabled, { key, onIndex, check });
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
