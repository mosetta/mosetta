import { ApiDraftError, DraftPolicy, DraftRefused } from './draftPolicy';
import type { IDraftRecord, IDraftStore, IDraftStores } from './draftPolicy';

const POOL_KEY = 'drafts/pool.json';
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CAS_ATTEMPTS = 4;
const JSON_TYPE = 'application/json; charset=utf-8';
const revisionsKey = (brand: string): string => `drafts/${brand}/revisions.json`;
const snapshotKey = (brand: string, generation: string): string => `drafts/${brand}/pool-${generation}.json`;
const revisionKey = (brand: string | undefined, channel: string): string => brand ? `${brand}:${channel}` : channel;

interface IPool {
  readonly drafts: readonly IDraftRecord[];
  readonly revisions: Readonly<Record<string, number>>;
}

interface ILikePool {
  readonly drafts?: unknown;
  readonly revisions?: unknown;
  readonly generations?: unknown;
}

interface IActivePool {
  readonly pool: IPool;
  readonly others: readonly IDraftRecord[];
  readonly etag: string | null;
  readonly generation: string | null;
  readonly generations: Readonly<Record<string, string>>;
}

export interface IDraftPoolChange {
  readonly replaced: IDraftRecord | null;
  readonly evicted: readonly IDraftRecord[];
}

function isDraftRecord(raw: unknown): raw is IDraftRecord {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<IDraftRecord>;
  return typeof candidate.id === 'string'
    && typeof candidate.channel === 'string'
    && typeof candidate.revision === 'number';
}

function parsePool(raw: ILikePool | null): IPool {
  const drafts = Array.isArray(raw?.drafts) ? raw.drafts.filter(isDraftRecord) : [];
  const revisions: Record<string, number> = Object.create(null) as Record<string, number>;
  if (raw?.revisions && typeof raw.revisions === 'object' && !Array.isArray(raw.revisions)) {
    for (const [key, rev] of Object.entries(raw.revisions)) {
      if (typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) revisions[key] = rev;
    }
  }
  for (const draft of drafts) {
    const key = revisionKey(draft.pkg, draft.channel);
    revisions[key] = Math.max(revisions[key] ?? 0, draft.revision);
  }
  return { drafts, revisions };
}

export async function drainBody(res: Response): Promise<void> {
  await res.arrayBuffer().catch(() => undefined);
}

async function readObject(store: IDraftStore, key: string, conditional: boolean): Promise<{ body: ILikePool | null; etag: string | null }> {
  const res = await store.get(key);
  if (res.status === 404) {
    await drainBody(res);
    return { body: null, etag: null };
  }
  const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
  if (!res.ok || (conditional && !etag)) {
    await drainBody(res);
    throw new ApiDraftError(`drafts: reading ${key} failed (${res.status})`, { status: res.ok ? 502 : res.status });
  }
  return { body: await res.json() as ILikePool, etag };
}

async function writePool(store: IDraftStore, key: string, input: { pool: object; etag: string | null; cacheControl?: string }): Promise<boolean> {
  const { pool, etag, cacheControl } = input;
  const res = await store.put(key, JSON.stringify(pool, null, 2), {
    contentType: JSON_TYPE,
    ...(cacheControl ? { cacheControl } : {}),
    ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
  });
  await drainBody(res);
  if (res.status === 412) return false;
  if (!res.ok) throw new ApiDraftError(`drafts: writing ${key} failed (${res.status})`, { status: res.status });
  return true;
}

function publicRecord(entry: IDraftRecord): Omit<IDraftRecord, 'by' | 'provenance'> {
  return {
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
  };
}

function legacyActivePool(visible: IPool, privatePool: IPool): IPool {
  const byId = new Map(privatePool.drafts.map((draft) => [revisionKey(draft.pkg, draft.id), draft]));
  const drafts = visible.drafts.map((draft) => byId.get(revisionKey(draft.pkg, draft.id))
    ?? { ...publicRecord(draft), by: null, provenance: {} });
  return { drafts, revisions: visible.revisions };
}

function generationsOf(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiDraftError('drafts: invalid public pool generations');
  const entries = Object.entries(raw);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string' && GENERATION.test(entry[1]))) {
    throw new ApiDraftError('drafts: invalid public pool generation');
  }
  return Object.fromEntries(entries);
}

/** The public pool is the commit point. Each palette's generation selects its own private snapshot. */
export class DraftPoolState {
  constructor(private readonly stores: IDraftStores) {}

  async list(brand: string): Promise<IDraftRecord[]> {
    const { pool } = await this.activePool(brand);
    return [...pool.drafts].sort(DraftPolicy.byNewest);
  }

  async reserveRevision(brand: string, channel: string): Promise<number> {
    const path = revisionsKey(brand);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { body, etag } = await readObject(this.stores.private, path, true);
      const revisions = body === null ? await this.legacyRevisions(brand) : parsePool(body).revisions;
      const revision = (revisions[channel] ?? 0) + 1;
      const next = { revisions: { ...revisions, [channel]: revision } };
      if (await writePool(this.stores.private, path, { pool: next, etag })) return revision;
    }
    throw new DraftRefused('draft refused: the revision allocator kept changing — try again');
  }

  async publish(brand: string, draft: IDraftRecord, poolSize: number): Promise<IDraftPoolChange> {
    const key = revisionKey(brand, draft.channel);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { pool, etag, others, generations, generation: previous } = await this.activePool(brand);
      const latest = Math.max(pool.revisions[key] ?? 0, pool.revisions[draft.channel] ?? 0);
      if (latest >= draft.revision) throw new DraftRefused('draft refused: a newer revision of this channel is already published');
      const { next, changed } = this.withDraft({ pool, draft, poolSize, key });
      const generation = crypto.randomUUID();
      const snapshot = snapshotKey(brand, generation);
      const staged = await writePool(this.stores.private, snapshot, { pool: next, etag: null });
      if (!staged) throw new ApiDraftError('drafts: the generated private snapshot already exists');
      const visible = {
        drafts: [...others, ...next.drafts].sort(DraftPolicy.byNewest).map(publicRecord),
        generations: { ...generations, [brand]: generation },
      };
      if (await writePool(this.stores.public, POOL_KEY, { pool: visible, etag, cacheControl: 'no-cache' })) {
        if (previous) await this.discardSnapshot(snapshotKey(brand, previous));
        return changed;
      }
      await this.discardSnapshot(snapshot);
    }
    throw new DraftRefused('draft refused: the pool kept changing under it — try again');
  }

  private withDraft(input: { pool: IPool; draft: IDraftRecord; poolSize: number; key: string }): { next: IPool; changed: IDraftPoolChange } {
    const { pool, draft, poolSize, key } = input;
    const own = pool.drafts;
    const replaced = own.find((held) => held.channel === draft.channel) ?? null;
    const ordered = [draft, ...own.filter((held) => held.channel !== draft.channel)].sort(DraftPolicy.byNewest);
    const limit = Math.max(1, poolSize);
    return {
      next: { drafts: ordered.slice(0, limit), revisions: { ...pool.revisions, [key]: draft.revision } },
      changed: { replaced, evicted: ordered.slice(limit) },
    };
  }

  private async legacyRevisions(brand: string): Promise<Record<string, number>> {
    const legacy = await readObject(this.stores.private, POOL_KEY, false);
    const { revisions } = parsePool(legacy.body);
    const prefix = `${brand}:`;
    const own: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [key, revision] of Object.entries(revisions)) {
      if (!key.includes(':') || key.startsWith(prefix)) {
        const channel = key.startsWith(prefix) ? key.slice(prefix.length) : key;
        own[channel] = Math.max(own[channel] ?? 0, revision);
      }
    }
    return own;
  }

  private async activePool(brand: string): Promise<IActivePool> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { body, etag } = await readObject(this.stores.public, POOL_KEY, true);
      const generations = generationsOf(body?.generations);
      const generation = Object.hasOwn(generations, brand) ? generations[brand] : null;
      const drafts = parsePool(body).drafts;
      const others = drafts.filter((draft) => draft.pkg && draft.pkg !== brand);
      if (!generation) {
        const visible = parsePool({ drafts: drafts.filter((draft) => !draft.pkg || draft.pkg === brand) });
        if (!visible.drafts.length) return { pool: visible, etag, others, generations, generation };
        const legacy = await readObject(this.stores.private, POOL_KEY, false);
        return { pool: legacyActivePool(visible, parsePool(legacy.body)), etag, others, generations, generation };
      }
      const staged = await readObject(this.stores.private, snapshotKey(brand, generation), false);
      if (staged.body) return { pool: parsePool(staged.body), etag, others, generations, generation };
      // Another commit can replace and remove this snapshot between our two reads.
    }
    throw new ApiDraftError('drafts: the private snapshot for the public pool is unavailable');
  }

  private async discardSnapshot(key: string): Promise<void> {
    try {
      await drainBody(await this.stores.private.delete(key));
    } catch {
      // safe: an unreachable snapshot can stay in storage if cleanup is interrupted
    }
  }
}
