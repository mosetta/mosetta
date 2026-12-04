// Draft builds of a tile palette: named channels (`pr-42`, `mr-17`, `agent-john`,
// `local-feat-hero`) backed by immutable folders `drafts/<pkg>/<channel>-v<revision>/`,
// a CAS-updated public pool, and matching private metadata for authors.
import {
  DEPS_INDEX_KEY,
  draftFolderOf,
  parseReleaseManifestKey,
  parseStoreIndex,
  RELEASE_MANIFEST_NAME,
  STORE_INDEX_KEY,
  stripHeavyFields,
} from '@mosetta/core/catalog';
import { ApiDraftError, DraftPolicy, DraftRefused, POOL_CHANNELS_MAX } from './draftPolicy';
import { DraftPoolState, drainBody } from './draftPoolState';
import type {
  IAddDraftResult,
  IDraftAuthorRecord,
  IDraftBuild,
  IDraftCatalogEntity,
  IDraftMetadata,
  IDraftRecord,
  IDraftStores,
  IPublishDraftOptions,
  TContentTypeOf,
} from './draftPolicy';

export { ApiDraftError, DraftPolicy, DraftRefused, POOL_CHANNELS_MAX, POOL_SIZE } from './draftPolicy';
export type {
  IAddDraftOptions,
  IAddDraftResult,
  IDraftAuthorRecord,
  IDraftBuild,
  IDraftCatalogEntity,
  IDraftMetadata,
  IDraftRecord,
  IDraftStore,
  IDraftStores,
  IPublishDraftOptions,
  TContentTypeOf,
  TDraftSource,
} from './draftPolicy';

/** Publishes a complete build and removes released draft folders from the active pool. */
export class DraftPoolManager {
  private readonly pool: DraftPoolState;

  constructor(private readonly stores: IDraftStores) {
    this.pool = new DraftPoolState(stores);
  }

  async list(brand: string): Promise<IDraftRecord[]> {
    return this.pool.list(brand);
  }

  async publish(options: IPublishDraftOptions): Promise<IAddDraftResult> {
    const { brand, build, record, contentTypeOf, now = new Date(), poolSize = POOL_CHANNELS_MAX } = options;
    const version = await this.verifyNextVersion(build.catalogs.public, brand);
    const meta = DraftPolicy.extractMetadata(record.provenance);
    const blocks = DraftPolicy.blocksOf(build.catalogs.public, brand);
    const revision = await this.pool.reserveRevision(brand, meta.channel);
    const draft = this.buildRecord({ brand, version, meta, blocks, record, now, revision });
    await this.writeBuildFiles({ brand, version, id: draft.id, build, contentTypeOf });
    const { replaced, evicted } = await this.pool.publish(brand, draft, poolSize);
    for (const old of [...(replaced ? [replaced] : []), ...evicted]) await this.removeDraft(brand, old.id);
    return { draft, ...(replaced ? { replaced: replaced.id } : {}), evicted: evicted.map((held) => held.id) };
  }

  private async verifyNextVersion(catalog: readonly IDraftCatalogEntity[], brand: string): Promise<string> {
    const version = DraftPolicy.versionOf(catalog, brand);
    if (!version) throw new DraftRefused(`draft refused: the build names no version of ${brand}`);
    const released = await this.stores.public.get(STORE_INDEX_KEY);
    const releasedVersion = released.ok
      ? parseStoreIndex(await released.json().catch(() => null))?.palettes[brand]?.latest ?? null
      : (await drainBody(released), null);
    if (releasedVersion && !DraftPolicy.isNewerVersion(version, releasedVersion)) {
      throw new DraftRefused(
        `draft refused: ${brand} ${releasedVersion} is released — a draft is built at the next version, not ${version} (raise the version in package.json)`,
      );
    }
    return version;
  }

  private buildRecord(input: {
    readonly brand: string;
    readonly version: string;
    readonly meta: IDraftMetadata;
    readonly blocks: readonly string[];
    readonly record: IDraftAuthorRecord;
    readonly now: Date;
    readonly revision: number;
  }): IDraftRecord {
    const { brand, version, meta, blocks, record, now, revision } = input;
    return {
      id: `${meta.channel}-v${revision}`,
      pkg: brand,
      channel: meta.channel,
      revision,
      version,
      at: now.toISOString(),
      by: record.by,
      source: meta.source,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.url ? { url: meta.url } : {}),
      ...(meta.branch ? { branch: meta.branch } : {}),
      ...(meta.actor ? { actor: meta.actor } : {}),
      provenance: record.provenance,
      blocks,
      ...(meta.note ? { note: meta.note } : {}),
    };
  }

  private async writeBuildFiles(input: {
    readonly brand: string;
    readonly version: string;
    readonly id: string;
    readonly build: IDraftBuild;
    readonly contentTypeOf: TContentTypeOf;
  }): Promise<void> {
    const { brand, version, id, build, contentTypeOf } = input;
    const folder = draftFolderOf(brand, id);
    for (const side of ['public', 'private'] as const) {
      const keys = build.files[side].filter((k) => k !== STORE_INDEX_KEY && k !== DEPS_INDEX_KEY && !parseReleaseManifestKey(k));
      for (const key of keys) {
        const bytes = await build.read(side, key);
        if (!bytes) throw new DraftRefused(`draft refused: ${side}/${key} was not sent`);
        const res = await this.stores[side].put(`${folder}${key}`, bytes, {
          contentType: contentTypeOf(key),
          ...(side === 'public' ? { cacheControl: 'public, max-age=31536000, immutable' } : {}),
        });
        await drainBody(res);
        if (!res.ok) throw new ApiDraftError(`drafts: writing ${side}/${folder}${key} failed (${res.status})`, { status: res.status });
      }
      // Write manifest.json last so a draft is only discoverable once whole.
      const manifest = JSON.stringify({
        version: 1,
        pkg: brand,
        release: version,
        entities: build.catalogs[side].map((e) => stripHeavyFields(e as Record<string, unknown>)),
      });
      const mRes = await this.stores[side].put(`${folder}${RELEASE_MANIFEST_NAME}`, manifest, {
        contentType: 'application/json; charset=utf-8',
        ...(side === 'public' ? { cacheControl: 'public, max-age=31536000, immutable' } : {}),
      });
      await drainBody(mRes);
      if (!mRes.ok) throw new ApiDraftError(`drafts: writing ${side}/${folder}${RELEASE_MANIFEST_NAME} failed (${mRes.status})`, { status: mRes.status });
    }
  }

  private async removeDraft(brand: string, id: string): Promise<void> {
    const folder = draftFolderOf(brand, id);
    try {
      for (const side of ['public', 'private'] as const) {
        const keys = (await this.stores[side].list(folder))
          .map((entry) => entry.key)
          .sort((a, b) => Number(b.endsWith(`/${RELEASE_MANIFEST_NAME}`)) - Number(a.endsWith(`/${RELEASE_MANIFEST_NAME}`)));
        for (const key of keys) await drainBody(await this.stores[side].delete(key));
      }
    } catch {
      // safe: cleanup of a detached folder must not undo the committed pool update
    }
  }
}
