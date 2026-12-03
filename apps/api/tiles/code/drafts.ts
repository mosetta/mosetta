// Draft builds of a tile palette: named channels (`pr-42`, `mr-17`, `agent-john`,
// `local-feat-hero`) backed by immutable folders `drafts/<pkg>/<channel>-v<revision>/`,
// CAS-updated `drafts/pool.json`, and a sanitized public mirror for the workbench.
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
import type {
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

interface IPool {
  readonly drafts: readonly IDraftRecord[];
  readonly revisions?: Readonly<Record<string, number>>;
}

interface IReservation {
  readonly draft: IDraftRecord;
  readonly replaced: IDraftRecord | null;
  readonly evicted: readonly IDraftRecord[];
}

const POOL_KEY = 'drafts/pool.json';
const CAS_ATTEMPTS = 4;

const revKeyOf = (brand: string, channel: string): string => `${brand}:${channel}`;

function isDraftRecord(raw: unknown): raw is IDraftRecord {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<IDraftRecord>;
  return typeof candidate.id === 'string'
    && typeof candidate.channel === 'string'
    && typeof candidate.revision === 'number';
}

function parseRevisions(raw: unknown, drafts: readonly IDraftRecord[]): Record<string, number> {
  const revisions: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, rev] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) revisions[key] = rev;
    }
  }
  for (const draft of drafts) {
    const key = draft.pkg ? revKeyOf(draft.pkg, draft.channel) : draft.channel;
    revisions[key] = Math.max(revisions[key] ?? 0, draft.revision);
  }
  return revisions;
}

async function drainBody(res: Response): Promise<void> {
  await res.arrayBuffer().catch(() => undefined);
}

/** Manages reading, publishing, pruning, and mirroring a project's draft channel pool. */
export class DraftPoolManager {
  constructor(private readonly stores: IDraftStores) {}

  static async listFrom(store: IDraftStore, brand?: string): Promise<IDraftRecord[]> {
    const { pool } = await DraftPoolManager.readPool(store);
    const filtered = brand ? pool.drafts.filter((d) => !d.pkg || d.pkg === brand) : pool.drafts;
    return [...filtered].sort(DraftPolicy.byNewest);
  }

  static async readPool(store: IDraftStore): Promise<{ pool: IPool; etag: string | null }> {
    const res = await store.get(POOL_KEY);
    if (res.status === 404) {
      await drainBody(res);
      return { pool: { drafts: [], revisions: {} }, etag: null };
    }
    if (!res.ok) {
      throw new ApiDraftError(`drafts: reading ${POOL_KEY} failed (${res.status})`, { status: res.status });
    }
    const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
    const value = await res.json() as Partial<IPool> | null;
    const drafts = Array.isArray(value?.drafts) ? value.drafts.filter(isDraftRecord) : [];
    const revisions = parseRevisions(value?.revisions, drafts);
    return { pool: { drafts, revisions }, etag };
  }

  async list(brand?: string): Promise<IDraftRecord[]> {
    return DraftPoolManager.listFrom(this.stores.private, brand);
  }

  async publish(options: IPublishDraftOptions): Promise<IAddDraftResult> {
    const { brand, build, record, contentTypeOf, now = new Date(), poolSize = POOL_CHANNELS_MAX } = options;
    const version = await this.verifyNextVersion(build.catalogs.public, brand);
    const meta = DraftPolicy.extractMetadata(record.provenance);
    const blocks = DraftPolicy.blocksOf(build.catalogs.public, brand);
    const reservation = await this.reserveSlot({ brand, version, meta, blocks, record, now, poolSize });
    await this.writeBuildFiles({ brand, version, id: reservation.draft.id, build, contentTypeOf });
    const toDelete = [
      ...(reservation.replaced ? [reservation.replaced.id] : []),
      ...reservation.evicted.map((d) => d.id),
    ];
    for (const oldId of toDelete) await this.removeDraft(brand, oldId);
    await this.mirrorPublicPool();
    return {
      draft: reservation.draft,
      ...(reservation.replaced ? { replaced: reservation.replaced.id } : {}),
      evicted: reservation.evicted.map((d) => d.id),
    };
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

  private async reserveSlot(input: {
    readonly brand: string;
    readonly version: string;
    readonly meta: IDraftMetadata;
    readonly blocks: readonly string[];
    readonly record: IDraftAuthorRecord;
    readonly now: Date;
    readonly poolSize: number;
  }): Promise<IReservation> {
    const { brand, version, meta, blocks, record, now, poolSize } = input;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { pool, etag } = await DraftPoolManager.readPool(this.stores.private);
      const revisions: Record<string, number> = { ...(pool.revisions ?? {}) };
      const revKey = revKeyOf(brand, meta.channel);
      const revision = (revisions[revKey] ?? 0) + 1;
      revisions[revKey] = revision;
      const made = this.buildRecord({ brand, version, meta, blocks, record, now, revision });
      const samePkg = pool.drafts.filter((d) => !d.pkg || d.pkg === brand);
      const otherPkgs = pool.drafts.filter((d) => d.pkg && d.pkg !== brand);
      const prev = samePkg.find((d) => d.channel === meta.channel) ?? null;
      const ordered = [made, ...samePkg.filter((d) => d.channel !== meta.channel)].sort(DraftPolicy.byNewest);
      const limit = Math.max(1, poolSize);
      const next: IPool = { drafts: [...ordered.slice(0, limit), ...otherPkgs].sort(DraftPolicy.byNewest), revisions };
      const res = await this.stores.private.put(POOL_KEY, JSON.stringify(next, null, 2), {
        contentType: 'application/json; charset=utf-8',
        ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
      });
      await drainBody(res);
      if (res.status === 412) continue;
      if (!res.ok) throw new ApiDraftError(`drafts: writing ${POOL_KEY} failed (${res.status})`, { status: res.status });
      return { draft: made, replaced: prev, evicted: ordered.slice(limit) };
    }
    throw new DraftRefused('draft refused: the pool kept changing under it — try again');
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
    for (const side of ['public', 'private'] as const) {
      const keys = (await this.stores[side].list(folder))
        .map((entry) => entry.key)
        .sort((a, b) => Number(b.endsWith(`/${RELEASE_MANIFEST_NAME}`)) - Number(a.endsWith(`/${RELEASE_MANIFEST_NAME}`)));
      for (const key of keys) await drainBody(await this.stores[side].delete(key));
    }
  }

  private async mirrorPublicPool(): Promise<void> {
    const drafts = (await this.list()).map((entry) => ({
      id: entry.id,
      ...(entry.pkg ? { pkg: entry.pkg } : {}),
      channel: entry.channel,
      revision: entry.revision,
      version: entry.version,
      at: entry.at,
      source: entry.source,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.branch ? { branch: entry.branch } : {}),
      ...(entry.actor ? { actor: entry.actor } : {}),
      ...(entry.note ? { note: entry.note } : {}),
      blocks: entry.blocks,
    }));
    const res = await this.stores.public.put(POOL_KEY, JSON.stringify({ drafts }, null, 2), {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-cache',
    });
    await drainBody(res);
  }
}
