import { AppError } from '@mosetta/core';
import { ISOLATE_ENTRY_MODULE, UNIVERSAL_GLUE_SOURCE } from '@mosetta/router/core';
import type { IArtifactRef, ILineInstruction } from '@mosetta/router/core';
import { ArtifactIntegrityMismatch } from '../errors';
import { LruCache } from '../internal/lruCache';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IResponseCache, TWorkerModule } from '../types';
import { entityDirOf } from '../router/closure';
import {
  ARTIFACT_LRU,
  ARTIFACT_STORE_CONTROL,
  asDescriptor,
  errorJson,
  isSiteIsolate,
  msg,
  privateDescriptorPathOf,
  sriOf,
  text,
  toBase64,
} from './shared';
import type { ILocated, IPrivateDescriptor, StoreResolver } from './shared';

interface IFetchedModule {
  readonly name: string;
  readonly ref: IArtifactRef;
  readonly located: ILocated | null;
  readonly code: string | null;
  readonly described: IPrivateDescriptor | null;
  readonly integrityMismatch: boolean;
}

/** Options for composing co-located wasm assets into an isolate module map. */
export interface IComposeAssetsOptions {
  readonly modules: Record<string, TWorkerModule>;
  readonly described: IPrivateDescriptor;
  readonly resolver: StoreResolver;
  readonly epoch: string;
  readonly provider?: string;
  readonly assets?: IMaterializedStoreAsset[];
}

/**
 * Fetches, SRI-verifies, caches, and composes isolate artifacts (JS modules and wasm binaries)
 * for `LineRunner`.
 */
export class ArtifactStore {
  private readonly artifacts = new LruCache<string, string>(ARTIFACT_LRU);

  private readonly binaries = new LruCache<string, ArrayBuffer>(8);

  private readonly compositionAssets = new WeakMap<Record<string, TWorkerModule>, readonly IMaterializedStoreAsset[]>();

  constructor(private readonly scope: string, private readonly mosaicCache: IResponseCache | null) {}

  assetsOf(modules: Record<string, TWorkerModule>): readonly IMaterializedStoreAsset[] {
    return this.compositionAssets.get(modules) ?? [];
  }

  /** Fetches every module and its descriptor in parallel, verifies SRI, and composes wasm assets. */
  async compose(iso: ILineInstruction, resolver: StoreResolver, epoch: string): Promise<Record<string, TWorkerModule> | Response> {
    const fetched = await Promise.all(Object.entries(iso.modules).map(([name, ref]) => this.fetchModule(name, ref, { resolver, epoch })));
    const assets: IMaterializedStoreAsset[] = [];
    const modules: Record<string, TWorkerModule> = { ...(iso.sources ?? {}), 'index.js': UNIVERSAL_GLUE_SOURCE };
    const site = isSiteIsolate(iso);
    for (const item of fetched) {
      const failure = await this.admitModule(item, { iso, site, modules, assets, resolver, epoch });
      if (failure) return failure;
    }
    this.compositionAssets.set(modules, Object.freeze(assets));
    return modules;
  }

  private async fetchModule(name: string, ref: IArtifactRef, ctx: { readonly resolver: StoreResolver; readonly epoch: string }): Promise<IFetchedModule> {
    const located = ctx.resolver.locate(ref);
    if (!located) return { name, ref, located: null, code: null, described: null, integrityMismatch: false };
    let integrityMismatch = false;
    const checkedArtifact = this.artifactOrThrow(located, ctx.epoch).catch((error: unknown) => {
      if (AppError.isAppError<ArtifactIntegrityMismatch>(error, 'ARTIFACT_INTEGRITY_MISMATCH')) integrityMismatch = true;
      else console.warn(`[mosetta factory gate] ${located.url} unreadable: ${msg(error)}`);
      return null;
    });
    const [code, described] = await Promise.all([checkedArtifact, this.describe(ref, ctx.resolver, ctx.epoch)]);
    return { name, ref, located, code, described, integrityMismatch };
  }

  private missingOrMismatchResponse(item: IFetchedModule, iso: ILineInstruction, site: boolean): Response | 'skip' | null {
    const { name, ref, located, code, described, integrityMismatch } = item;
    if (!located) return text(502, `mosetta factory gate: unresolvable store ref for "${name}"`);
    if (code === null && site && name !== ISOLATE_ENTRY_MODULE) {
      console.warn(`[mosetta factory gate] ${iso.cacheId}: ${ref.path} left out of the set (missing or not what its tile descriptor names)`);
      return 'skip';
    }
    if (integrityMismatch) return errorJson(502, { code: 'INTEGRITY_MISMATCH', name, id: described?.id ?? ref.path });
    if (code === null) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name, store: ref.store, path: ref.path });
    return null;
  }

  private async admitModule(
    item: IFetchedModule,
    ctx: {
      readonly iso: ILineInstruction;
      readonly site: boolean;
      readonly modules: Record<string, TWorkerModule>;
      readonly assets: IMaterializedStoreAsset[];
      readonly resolver: StoreResolver;
      readonly epoch: string;
    },
  ): Promise<Response | null> {
    const issue = this.missingOrMismatchResponse(item, ctx.iso, ctx.site);
    if (issue === 'skip') return null;
    if (issue) return issue;
    const { name, ref, located, code, described } = item;
    ctx.modules[name] = code!;
    const integrity = located!.integrity ?? described?.integrity;
    const verifiedSource = Boolean(located!.asset && integrity && (await sriOf(code!)) === integrity);
    if (verifiedSource && located!.asset && integrity) {
      ctx.assets.push(Object.freeze({ ...located!.asset, integrity }));
    }
    if (!described) return null;
    return this.verifyDescribedModule({ name, ref, code: code!, described, verifiedSource }, ctx);
  }

  private async verifyDescribedModule(
    item: { readonly name: string; readonly ref: IArtifactRef; readonly code: string; readonly described: IPrivateDescriptor; readonly verifiedSource: boolean },
    ctx: { readonly modules: Record<string, TWorkerModule>; readonly assets: IMaterializedStoreAsset[]; readonly resolver: StoreResolver; readonly epoch: string },
  ): Promise<Response | null> {
    if (item.described.integrity && (await sriOf(item.code)) !== item.described.integrity) {
      return errorJson(502, { code: 'INTEGRITY_MISMATCH', name: item.name, id: item.described.id });
    }
    const missing = await this.composeAssets({
      modules: ctx.modules,
      described: item.described,
      resolver: ctx.resolver,
      epoch: ctx.epoch,
      provider: item.ref.provider,
      assets: item.verifiedSource ? ctx.assets : [],
    });
    return missing ? errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name: missing, store: item.ref.store }) : null;
  }

  async describe(ref: IArtifactRef, resolver: StoreResolver, epoch: string): Promise<IPrivateDescriptor | null> {
    if (ref.store !== 'provider-private') return null;
    try {
      const descPath = privateDescriptorPathOf(ref.path);
      if (descPath) {
        const located = resolver.locate({ store: 'provider-private', path: descPath, ...(ref.provider ? { provider: ref.provider } : {}) });
        const raw = located ? await this.artifact(located, epoch) : null;
        return raw === null ? null : asDescriptor(JSON.parse(raw));
      }
    } catch {
      // fallback: broken or unreadable descriptor composes without metadata, like a provider without a catalog
    }
    return null;
  }

  async composeAssets(options: IComposeAssetsOptions): Promise<string | null> {
    const { modules, described, resolver, epoch, provider, assets = [] } = options;
    const dir = entityDirOf(described.id);
    for (const asset of described.assets ?? []) {
      if (!asset.endsWith('.wasm') || modules[asset] !== undefined) continue;
      const located = resolver.locate({ store: 'provider-private', path: `${dir}/${asset}`, ...(provider ? { provider } : {}) });
      const bytes = located ? await this.artifactBytes(located, epoch) : null;
      if (!bytes) return `${described.id}/${asset}`;
      modules[asset] = { wasm: bytes };
      if (located?.asset) {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        assets.push(Object.freeze({ ...located.asset, integrity: `sha256-${toBase64(digest)}` }));
      }
    }
    return null;
  }

  async artifactBytes(located: ILocated, epoch: string): Promise<ArrayBuffer | null> {
    const key = `${epoch}|${located.url}|${located.integrity ?? ''}`;
    const hit = this.binaries.peek(key);
    if (hit !== undefined) return hit;
    const res = await located.read();
    if (!res.ok) return null;
    const bytes = await res.arrayBuffer();
    this.binaries.set(key, bytes);
    return bytes;
  }

  async artifact(located: ILocated, epoch: string): Promise<string | null> {
    try {
      return await this.artifactOrThrow(located, epoch);
    } catch (caught) {
      // fallback: unreadable or integrity-mismatched artifact returns null so callers degrade cleanly
      console.warn(`[mosetta factory gate] ${located.url} unreadable: ${msg(caught)}`);
      return null;
    }
  }

  async artifactOrThrow(located: ILocated, epoch: string): Promise<string | null> {
    const key = `${epoch}|${located.url}|${located.integrity ?? ''}`;
    const hit = this.artifacts.get(key);
    if (hit !== undefined) return hit;
    const edgeKey = this.mosaicCache ? new Request(`https://artifacts.mosetta.invalid/?key=${encodeURIComponent(`${this.scope}|${key}`)}`) : null;
    const kept = edgeKey ? await this.mosaicCache!.match(edgeKey).catch(() => undefined) : undefined;
    let code: string;
    if (kept) {
      code = await kept.text();
    } else {
      const res = await located.read();
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      code = await res.text();
    }
    if (located.integrity && (await sriOf(code)) !== located.integrity) {
      throw new ArtifactIntegrityMismatch('The artifact bytes do not match the pinned integrity');
    }
    if (!kept && edgeKey) {
      await this.mosaicCache!.put(edgeKey, new Response(code, { headers: { 'cache-control': ARTIFACT_STORE_CONTROL } })).catch(() => undefined);
    }
    this.artifacts.set(key, code);
    return code;
  }
}
