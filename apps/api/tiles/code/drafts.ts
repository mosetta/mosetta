// Draft builds of a tile palette: named channels (`pr-42`, `mr-17`, `agent-john`,
// `local-feat-hero`) backed by immutable folders `drafts/<channel>-v<revision>/`,
// CAS-updated `drafts/pool.json`, and a sanitized public mirror for the workbench.
import { ApiDraftError, DraftPolicy, DraftRefused, POOL_CHANNELS_MAX } from './draftPolicy';
import type {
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

const folderOf = (id: string): string => `drafts/${id}/`;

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
      if (typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) {
        revisions[key] = rev;
      }
    }
  }
  for (const draft of drafts) {
    revisions[draft.channel] = Math.max(revisions[draft.channel] ?? 0, draft.revision);
  }
  return revisions;
}

async function drainBody(res: Response): Promise<void> {
  await res.arrayBuffer().catch(() => undefined);
}

/** Manages reading, publishing, pruning, and mirroring a palette's draft channel pool. */
export class DraftPoolManager {
  constructor(private readonly stores: IDraftStores) {}

  static async listFrom(store: IDraftStore): Promise<IDraftRecord[]> {
    const { pool } = await DraftPoolManager.readPool(store);
    return [...pool.drafts].sort(DraftPolicy.byNewest);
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

  async list(): Promise<IDraftRecord[]> {
    return DraftPoolManager.listFrom(this.stores.private);
  }

  async publish(options: IPublishDraftOptions): Promise<IAddDraftResult> {
    const { brand, build, record, contentTypeOf, now = new Date(), poolSize = POOL_CHANNELS_MAX } = options;
    const version = await this.verifyNextVersion(build.catalogs.public, brand);
    const meta = DraftPolicy.extractMetadata(record.provenance);
    const blocks = DraftPolicy.blocksOf(build.catalogs.public, brand);
    const reservation = await this.reserveSlot({
      version,
      meta,
      blocks,
      record,
      now,
      poolSize,
    });
    await this.writeBuildFiles(reservation.draft.id, build, contentTypeOf);
    const toDelete = [
      ...(reservation.replaced ? [reservation.replaced.id] : []),
      ...reservation.evicted.map((d) => d.id),
    ];
    for (const oldId of toDelete) {
      await this.removeDraft(oldId);
    }
    await this.mirrorPublicPool();
    return {
      draft: reservation.draft,
      ...(reservation.replaced ? { replaced: reservation.replaced.id } : {}),
      evicted: reservation.evicted.map((d) => d.id),
    };
  }

  private async verifyNextVersion(catalog: readonly IDraftCatalogEntity[], brand: string): Promise<string> {
    const version = DraftPolicy.versionOf(catalog, brand);
    if (!version) {
      throw new DraftRefused(`draft refused: the build names no version of ${brand}`);
    }
    const released = await this.stores.public.get('modules.json');
    const releasedVersion = released.ok
      ? DraftPolicy.versionOf(await released.json() as IDraftCatalogEntity[], brand)
      : (await drainBody(released), null);
    if (releasedVersion && !DraftPolicy.isNewerVersion(version, releasedVersion)) {
      throw new DraftRefused(
        `draft refused: ${brand} ${releasedVersion} is released — a draft is built at the next version, not ${version} (raise the version in package.json)`,
      );
    }
    return version;
  }

  private async reserveSlot(input: {
    readonly version: string;
    readonly meta: IDraftMetadata;
    readonly blocks: readonly string[];
    readonly record: IDraftAuthorRecord;
    readonly now: Date;
    readonly poolSize: number;
  }): Promise<IReservation> {
    const { version, meta, blocks, record, now, poolSize } = input;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { pool, etag } = await DraftPoolManager.readPool(this.stores.private);
      const revisions: Record<string, number> = { ...(pool.revisions ?? {}) };
      const revision = (revisions[meta.channel] ?? 0) + 1;
      revisions[meta.channel] = revision;
      const made = this.buildRecord({ version, meta, blocks, record, now, revision });
      const prev = pool.drafts.find((d) => d.channel === meta.channel) ?? null;
      const others = pool.drafts.filter((d) => d.channel !== meta.channel);
      const ordered = [made, ...others].sort(DraftPolicy.byNewest);
      const limit = Math.max(1, poolSize);
      const next: IPool = { drafts: ordered.slice(0, limit), revisions };
      const res = await this.stores.private.put(POOL_KEY, JSON.stringify(next, null, 2), {
        contentType: 'application/json; charset=utf-8',
        ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
      });
      await drainBody(res);
      if (res.status === 412) continue;
      if (!res.ok) {
        throw new ApiDraftError(`drafts: writing ${POOL_KEY} failed (${res.status})`, { status: res.status });
      }
      return { draft: made, replaced: prev, evicted: ordered.slice(limit) };
    }
    throw new DraftRefused('draft refused: the pool kept changing under it — try again');
  }

  private buildRecord(input: {
    readonly version: string;
    readonly meta: IDraftMetadata;
    readonly blocks: readonly string[];
    readonly record: IDraftAuthorRecord;
    readonly now: Date;
    readonly revision: number;
  }): IDraftRecord {
    const { version, meta, blocks, record, now, revision } = input;
    return {
      id: `${meta.channel}-v${revision}`,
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

  private async writeBuildFiles(id: string, build: IDraftBuild, contentTypeOf: TContentTypeOf): Promise<void> {
    const folder = folderOf(id);
    for (const side of ['public', 'private'] as const) {
      // Write the catalog last so a draft is only discoverable once whole.
      const keys = [...build.files[side]].sort(
        (a, b) => Number(a === 'modules.json') - Number(b === 'modules.json'),
      );
      for (const key of keys) {
        const bytes = await build.read(side, key);
        if (!bytes) {
          throw new DraftRefused(`draft refused: ${side}/${key} was not sent`);
        }
        const res = await this.stores[side].put(`${folder}${key}`, bytes, {
          contentType: contentTypeOf(key),
          ...(side === 'public' ? { cacheControl: 'public, max-age=31536000, immutable' } : {}),
        });
        await drainBody(res);
        if (!res.ok) {
          throw new ApiDraftError(`drafts: writing ${side}/${folder}${key} failed (${res.status})`, {
            status: res.status,
          });
        }
      }
    }
  }

  private async removeDraft(id: string): Promise<void> {
    const folder = folderOf(id);
    for (const side of ['public', 'private'] as const) {
      const keys = (await this.stores[side].list(folder))
        .map((entry) => entry.key)
        .sort((a, b) => Number(b.endsWith('/modules.json')) - Number(a.endsWith('/modules.json')));
      for (const key of keys) {
        await drainBody(await this.stores[side].delete(key));
      }
    }
  }

  private async mirrorPublicPool(): Promise<void> {
    const drafts = (await this.list()).map((entry) => ({
      id: entry.id,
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

/** @deprecated Use `DraftPolicy.normalizeChannel(raw)` instead. */
export function normalizeChannel(raw: unknown): string {
  return DraftPolicy.normalizeChannel(raw);
}

/** @deprecated Use `DraftPoolManager.listFrom(store)` instead. */
export async function draftsOf(store: IDraftStore): Promise<IDraftRecord[]> {
  return DraftPoolManager.listFrom(store);
}

/** @deprecated Use `new DraftPoolManager(stores).publish(...)` instead. */
export async function addDraft(
  ...args: [
    stores: IDraftStores,
    brand: string,
    build: IDraftBuild,
    record: IDraftAuthorRecord,
    options: IAddDraftOptions,
  ]
): Promise<IAddDraftResult> {
  const [stores, brand, build, record, options] = args;
  return new DraftPoolManager(stores).publish({ brand, build, record, ...options });
}
