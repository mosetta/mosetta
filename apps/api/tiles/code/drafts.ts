// DRAFT BUILDS of a tile palette: a build that is no release. It lies in the palette's stores a
// folder down — `drafts/<n>/` beside the released code, its own `modules.json` on both sides — and
// never enters the palette's catalogs: the site does not see it, a page naming it is not published,
// a release does not meet it. A look with overrides lays the blocks it is asked for over the
// palette, for whoever looks so.
//
// A draft is NUMBERED: the numbers only grow, a number is written once and never over. The palette
// keeps the last POOL_SIZE of them — the next one takes the oldest's place, its files gone; what
// pages or links name is not looked at. The pool's index is `drafts/pool.json` in the private store,
// written over exactly the copy read (two drafts at once take two numbers); the public store keeps
// a copy of what the workbench shows of it — numbers, versions, times, blocks; who and from where
// stay private.
//
// A draft is built at the version the next release will take: it is not in the catalogs, so the
// rule "a released version never changes" never meets it — but a draft at or below what is released
// has nothing to show and is refused.

/** what the pool keeps of a palette */
export const POOL_SIZE = 10;

/** the store a draft is written to — a side of the palette, as the host granted it */
export interface IDraftStore {
  get(key: string): Promise<Response>;
  put(key: string, body: string | Uint8Array, meta?: { contentType?: string; cacheControl?: string; ifMatch?: string; ifNoneMatch?: '*' }): Promise<Response>;
  delete(key: string): Promise<Response>;
  list(prefix: string): Promise<readonly { key: string }[]>;
}

export interface IDraftRecord {
  readonly n: number;
  /** the version its tiles carry — the next release's */
  readonly version: string;
  readonly at: string;
  readonly by: unknown;
  /** where the build comes from: a snapshot of the palette's sources, a commit */
  readonly provenance: Readonly<Record<string, unknown>>;
  /** what it is for, as whoever built it said (the assistant's words, a commit's subject) */
  readonly note?: string;
  /** the blocks it holds — the names a look takes them by */
  readonly blocks: readonly string[];
}

interface IPool {
  readonly drafts: readonly IDraftRecord[];
}

const POOL_KEY = 'drafts/pool.json';
const ATTEMPTS = 4;

/** why a draft is not taken — said to the one who sent it */
export class DraftRefused extends Error {}

const folderOf = (n: number): string => `drafts/${n}/`;

/** the most a draft's note says */
const NOTE_MAX = 140;

/** a note as kept: one line, not too long — or none */
const noteOf = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const line = raw.split('\n')[0].trim();
  return line ? line.slice(0, NOTE_MAX) : undefined;
};

async function readPool(store: IDraftStore): Promise<{ pool: IPool; etag: string | null }> {
  const res = await store.get(POOL_KEY);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return { pool: { drafts: [] }, etag: null };
  }
  if (!res.ok) throw new Error(`drafts: reading ${POOL_KEY} failed (${res.status})`);
  const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
  const value = await res.json() as Partial<IPool> | null;
  return { pool: { drafts: Array.isArray(value?.drafts) ? value.drafts : [] }, etag };
}

/** the drafts a palette keeps, newest first */
export async function draftsOf(store: IDraftStore): Promise<IDraftRecord[]> {
  return [...(await readPool(store)).pool.drafts].sort((a, b) => b.n - a.n);
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

const newer = (a: string, b: string): boolean => {
  const x = VERSION_RE.exec(a)!.slice(1).map(Number);
  const y = VERSION_RE.exec(b)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

interface IEntity {
  readonly id?: unknown;
  readonly reference?: { readonly type?: unknown; readonly namespace?: unknown; readonly name?: unknown; readonly version?: unknown };
}

/** the version of the palette a catalog describes (its distribution entry), or null */
function versionOf(catalog: readonly IEntity[], brand: string): string | null {
  let latest: string | null = null;
  for (const entity of catalog) {
    const ref = entity.reference;
    if (ref?.type !== 'distribution' || ref.namespace !== brand || typeof ref.version !== 'string' || !VERSION_RE.test(ref.version)) continue;
    if (latest === null || newer(ref.version, latest)) latest = ref.version;
  }
  return latest;
}

/** the blocks a catalog holds, by name */
const blocksOf = (catalog: readonly IEntity[], brand: string): string[] => [...new Set(catalog
  .filter((entity) => entity.reference?.type === 'component' && entity.reference.namespace === brand && typeof entity.reference.name === 'string')
  .map((entity) => entity.reference!.name as string))].sort();

/** a file's content type, by its name */
export type TContentTypeOf = (key: string) => string;

/** a draft's files gone — the catalogs first, so a half-gone draft is no draft */
async function removeDraft(stores: { public: IDraftStore; private: IDraftStore }, n: number): Promise<void> {
  const folder = folderOf(n);
  for (const side of ['public', 'private'] as const) {
    const keys = (await stores[side].list(folder)).map((o) => o.key)
      .sort((a, b) => Number(b.endsWith('/modules.json')) - Number(a.endsWith('/modules.json')));
    for (const key of keys) {
      const res = await stores[side].delete(key);
      await res.arrayBuffer().catch(() => undefined);
    }
  }
}

/** what the workbench reads of a palette's pool — the private index's drafts, without who and from where */
async function mirrorPool(stores: { public: IDraftStore; private: IDraftStore }): Promise<void> {
  const drafts = (await draftsOf(stores.private)).map(({ n, version, at, note, blocks }) => ({ n, version, at, ...(note ? { note } : {}), blocks }));
  const res = await stores.public.put(POOL_KEY, JSON.stringify({ drafts }, null, 2), { contentType: 'application/json; charset=utf-8', cacheControl: 'no-cache' });
  await res.arrayBuffer().catch(() => undefined);
}

/**
 * A build of `brand` added to its pool as the next draft: its files written under the draft's
 * folder (the catalogs last — a draft whose catalog is there is whole), the pool's index over
 * exactly the copy read, the oldest beyond the pool's size gone with its files.
 */
export async function addDraft(
  stores: { public: IDraftStore; private: IDraftStore },
  brand: string,
  build: { catalogs: { public: readonly IEntity[]; private: readonly IEntity[] }; files: { public: readonly string[]; private: readonly string[] }; read(side: 'public' | 'private', key: string): Promise<Uint8Array | null> },
  record: { by: unknown; provenance: Readonly<Record<string, unknown>> },
  { contentTypeOf, now = new Date() }: { contentTypeOf: TContentTypeOf; now?: Date },
): Promise<{ draft: IDraftRecord; evicted: number[] }> {
  const version = versionOf(build.catalogs.public, brand);
  if (!version) throw new DraftRefused(`draft refused: the build names no version of ${brand}`);
  const released = await stores.public.get('modules.json');
  const releasedVersion = released.ok ? versionOf(await released.json() as IEntity[], brand) : (await released.arrayBuffer(), null);
  if (releasedVersion && !newer(version, releasedVersion)) {
    throw new DraftRefused(`draft refused: ${brand} ${releasedVersion} is released — a draft is built at the next version, not ${version} (raise the version in package.json)`);
  }
  // the number first: taken in the index over exactly the copy read, so two drafts at once never share one
  let draft: IDraftRecord | null = null;
  let evicted: IDraftRecord[] = [];
  for (let attempt = 0; attempt < ATTEMPTS && !draft; attempt++) {
    const { pool, etag } = await readPool(stores.private);
    const n = pool.drafts.reduce((max, d) => Math.max(max, d.n), 0) + 1;
    const note = noteOf(record.provenance.note);
    const made: IDraftRecord = { n, version, at: now.toISOString(), by: record.by, provenance: record.provenance, blocks: blocksOf(build.catalogs.public, brand), ...(note ? { note } : {}) };
    const kept = [...pool.drafts, made].sort((a, b) => b.n - a.n);
    const next: IPool = { drafts: kept.slice(0, POOL_SIZE) };
    const res = await stores.private.put(POOL_KEY, JSON.stringify(next, null, 2), { contentType: 'application/json; charset=utf-8', ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }) });
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 412) continue;
    if (!res.ok) throw new Error(`drafts: writing ${POOL_KEY} failed (${res.status})`);
    draft = made;
    evicted = kept.slice(POOL_SIZE);
  }
  if (!draft) throw new DraftRefused('draft refused: the pool kept changing under it — try again');
  const folder = folderOf(draft.n);
  for (const side of ['public', 'private'] as const) {
    // the catalog last: until it is there, the draft is not
    const keys = [...build.files[side]].sort((a, b) => Number(a === 'modules.json') - Number(b === 'modules.json'));
    for (const key of keys) {
      const bytes = await build.read(side, key);
      if (!bytes) throw new DraftRefused(`draft refused: ${side}/${key} was not sent`);
      const res = await stores[side].put(`${folder}${key}`, bytes, { contentType: contentTypeOf(key), ...(side === 'public' ? { cacheControl: 'public, max-age=31536000, immutable' } : {}) });
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`drafts: writing ${side}/${folder}${key} failed (${res.status})`);
    }
  }
  for (const old of evicted) await removeDraft(stores, old.n);
  await mirrorPool(stores);
  return { draft, evicted: evicted.map((d) => d.n) };
}
