// DRAFT BUILDS of a tile palette: a build that is no release, organized by named CHANNELS
// (`pr-42`, `mr-17`, `agent-john`, `local-feat-hero`) instead of an unnamed FIFO queue.
//
// Each push into a channel writes to a fresh immutable folder `drafts/<channel>-v<revision>/`
// (so CDN `immutable` caching and FactoryGate's per-epoch catalog cache never see stale bytes),
// atomically updates the channel's entry in `drafts/pool.json`, and deletes both the channel's
// previous revision and any tail channels beyond POOL_CHANNELS_MAX.
//
// The private `drafts/pool.json` keeps full records plus a monotonic `revisions` map (`channel -> n`)
// so even a removed and recreated channel never reuses an older CDN folder. The public mirror keeps
// only safe display metadata for the workbench and corner preview menu.

/** maximum number of active draft channels kept per palette */
export const POOL_CHANNELS_MAX = 50;
/** alias kept for callers/tests inspecting the pool capacity */
export const POOL_SIZE = POOL_CHANNELS_MAX;

export type TDraftSource = 'github-pr' | 'gitlab-mr' | 'agent' | 'local' | 'ci';

const VALID_SOURCES: ReadonlySet<string> = new Set(['github-pr', 'gitlab-mr', 'agent', 'local', 'ci']);

/** the store a draft is written to — a side of the palette, as the host granted it */
export interface IDraftStore {
  get(key: string): Promise<Response>;
  put(key: string, body: string | Uint8Array, meta?: { contentType?: string; cacheControl?: string; ifMatch?: string; ifNoneMatch?: '*' }): Promise<Response>;
  delete(key: string): Promise<Response>;
  list(prefix: string): Promise<readonly { key: string }[]>;
}

export interface IDraftRecord {
  /** immutable folder/override slug (`<channel>-v<revision>`, e.g. `pr-42-v2`) */
  readonly id: string;
  /** logical channel name (e.g. `pr-42`, `mr-17`, `agent-john`, `local-feat-hero`) */
  readonly channel: string;
  /** monotonic revision number inside `channel` (1, 2, 3, ...) */
  readonly revision: number;
  /** the version its tiles carry — the next release's */
  readonly version: string;
  readonly at: string;
  readonly by: unknown;
  /** origin kind used by the UI to render badges */
  readonly source: TDraftSource;
  /** human-readable title (e.g. PR title or task summary) */
  readonly title?: string;
  /** optional https:// link to the PR / MR */
  readonly url?: string;
  readonly branch?: string;
  readonly actor?: string;
  /** where the build comes from: a snapshot of the palette's sources, a commit */
  readonly provenance: Readonly<Record<string, unknown>>;
  /** what it is for, as whoever built it said (the assistant's words, a commit's subject) */
  readonly note?: string;
  /** the blocks it holds — the names a look takes them by */
  readonly blocks: readonly string[];
}

interface IPool {
  readonly drafts: readonly IDraftRecord[];
  readonly revisions?: Readonly<Record<string, number>>;
}

const POOL_KEY = 'drafts/pool.json';
const ATTEMPTS = 4;

/** why a draft is not taken — said to the one who sent it */
export class DraftRefused extends Error {}

const folderOf = (id: string): string => `drafts/${id}/`;

const TEXT_MAX = 140;
const CHANNEL_MAX = 48;

const cleanLine = (raw: unknown, max = TEXT_MAX): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const line = raw.split('\n')[0].trim();
  return line ? line.slice(0, max) : undefined;
};

/** Normalizes any raw string into a valid lowercase slug for a draft channel. */
export function normalizeChannel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, CHANNEL_MAX);
}

function channelFromProvenance(provenance: Readonly<Record<string, unknown>>, source: TDraftSource): string {
  const explicit = normalizeChannel(provenance.channel);
  if (explicit) return explicit;
  if (source === 'agent') {
    const actor = normalizeChannel(provenance.actor);
    return actor ? `agent-${actor}`.slice(0, CHANNEL_MAX) : 'agent';
  }
  const branch = normalizeChannel(provenance.branch);
  if (branch) return `local-${branch}`.slice(0, CHANNEL_MAX);
  return 'default';
}

function sourceFromProvenance(provenance: Readonly<Record<string, unknown>>): TDraftSource {
  const raw = typeof provenance.source === 'string' ? provenance.source.trim().toLowerCase() : '';
  if (VALID_SOURCES.has(raw)) return raw as TDraftSource;
  if (provenance.built === 'platform' || provenance.built === 'browser') return 'agent';
  return 'local';
}

function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

async function readPool(store: IDraftStore): Promise<{ pool: IPool; etag: string | null }> {
  const res = await store.get(POOL_KEY);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return { pool: { drafts: [], revisions: {} }, etag: null };
  }
  if (!res.ok) throw new Error(`drafts: reading ${POOL_KEY} failed (${res.status})`);
  const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
  const value = await res.json() as Partial<IPool> | null;
  const drafts = Array.isArray(value?.drafts)
    ? value.drafts.filter((raw: unknown): raw is IDraftRecord => {
      if (!raw || typeof raw !== 'object') return false;
      const d = raw as Partial<IDraftRecord>;
      return typeof d.id === 'string' && typeof d.channel === 'string' && typeof d.revision === 'number';
    })
    : [];
  const revisions: Record<string, number> = {};
  if (value?.revisions && typeof value.revisions === 'object' && !Array.isArray(value.revisions)) {
    for (const [key, rev] of Object.entries(value.revisions)) {
      if (typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) revisions[key] = rev;
    }
  }
  for (const d of drafts) {
    revisions[d.channel] = Math.max(revisions[d.channel] ?? 0, d.revision);
  }
  return { pool: { drafts, revisions }, etag };
}

const byNewest = (a: IDraftRecord, b: IDraftRecord): number => {
  const diff = Date.parse(b.at) - Date.parse(a.at);
  if (Number.isFinite(diff) && diff !== 0) return diff;
  if (b.revision !== a.revision) return b.revision - a.revision;
  return b.id.localeCompare(a.id);
};

/** the drafts a palette keeps, newest first (one active revision per channel) */
export async function draftsOf(store: IDraftStore): Promise<IDraftRecord[]> {
  return [...(await readPool(store)).pool.drafts].sort(byNewest);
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
async function removeDraft(stores: { public: IDraftStore; private: IDraftStore }, id: string): Promise<void> {
  const folder = folderOf(id);
  for (const side of ['public', 'private'] as const) {
    const keys = (await stores[side].list(folder)).map((o) => o.key)
      .sort((a, b) => Number(b.endsWith('/modules.json')) - Number(a.endsWith('/modules.json')));
    for (const key of keys) {
      const res = await stores[side].delete(key);
      await res.arrayBuffer().catch(() => undefined);
    }
  }
}

/** what the workbench reads of a palette's pool — safe display metadata without tokens or raw provenance */
async function mirrorPool(stores: { public: IDraftStore; private: IDraftStore }): Promise<void> {
  const drafts = (await draftsOf(stores.private)).map(({ id, channel, revision, version, at, source, title, url, branch, actor, note, blocks }) => ({
    id,
    channel,
    revision,
    version,
    at,
    source,
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    ...(branch ? { branch } : {}),
    ...(actor ? { actor } : {}),
    ...(note ? { note } : {}),
    blocks,
  }));
  const res = await stores.public.put(POOL_KEY, JSON.stringify({ drafts }, null, 2), { contentType: 'application/json; charset=utf-8', cacheControl: 'no-cache' });
  await res.arrayBuffer().catch(() => undefined);
}

/**
 * A build of `brand` added to its channel: its files written under `drafts/<channel>-v<rev>/`
 * (the catalogs last — a draft whose catalog is there is whole), the channel index updated over
 * exactly the copy read, and both the channel's previous revision and any tail channels beyond
 * `POOL_CHANNELS_MAX` removed with their files.
 */
export async function addDraft(
  stores: { public: IDraftStore; private: IDraftStore },
  brand: string,
  build: { catalogs: { public: readonly IEntity[]; private: readonly IEntity[] }; files: { public: readonly string[]; private: readonly string[] }; read(side: 'public' | 'private', key: string): Promise<Uint8Array | null> },
  record: { by: unknown; provenance: Readonly<Record<string, unknown>> },
  { contentTypeOf, now = new Date(), poolSize = POOL_CHANNELS_MAX }: { contentTypeOf: TContentTypeOf; now?: Date; poolSize?: number },
): Promise<{ draft: IDraftRecord; replaced?: string; evicted: string[] }> {
  const version = versionOf(build.catalogs.public, brand);
  if (!version) throw new DraftRefused(`draft refused: the build names no version of ${brand}`);
  const released = await stores.public.get('modules.json');
  const releasedVersion = released.ok ? versionOf(await released.json() as IEntity[], brand) : (await released.arrayBuffer(), null);
  if (releasedVersion && !newer(version, releasedVersion)) {
    throw new DraftRefused(`draft refused: ${brand} ${releasedVersion} is released — a draft is built at the next version, not ${version} (raise the version in package.json)`);
  }
  const source = sourceFromProvenance(record.provenance);
  const channel = channelFromProvenance(record.provenance, source);
  const title = cleanLine(record.provenance.title);
  const url = safeHttpsUrl(record.provenance.url);
  const branch = cleanLine(record.provenance.branch, 120);
  const actor = cleanLine(record.provenance.actor, 80);
  const note = cleanLine(record.provenance.note);

  let draft: IDraftRecord | null = null;
  let replaced: IDraftRecord | null = null;
  let evicted: IDraftRecord[] = [];
  for (let attempt = 0; attempt < ATTEMPTS && !draft; attempt++) {
    const { pool, etag } = await readPool(stores.private);
    const revisions: Record<string, number> = { ...(pool.revisions ?? {}) };
    const revision = (revisions[channel] ?? 0) + 1;
    revisions[channel] = revision;
    const id = `${channel}-v${revision}`;
    const prev = pool.drafts.find((d) => d.channel === channel) ?? null;
    const made: IDraftRecord = {
      id,
      channel,
      revision,
      version,
      at: now.toISOString(),
      by: record.by,
      source,
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(branch ? { branch } : {}),
      ...(actor ? { actor } : {}),
      provenance: record.provenance,
      blocks: blocksOf(build.catalogs.public, brand),
      ...(note ? { note } : {}),
    };
    const others = pool.drafts.filter((d) => d.channel !== channel);
    const ordered = [made, ...others].sort(byNewest);
    const limit = Math.max(1, poolSize);
    const next: IPool = { drafts: ordered.slice(0, limit), revisions };
    const res = await stores.private.put(POOL_KEY, JSON.stringify(next, null, 2), { contentType: 'application/json; charset=utf-8', ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }) });
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 412) continue;
    if (!res.ok) throw new Error(`drafts: writing ${POOL_KEY} failed (${res.status})`);
    draft = made;
    replaced = prev;
    evicted = ordered.slice(limit);
  }
  if (!draft) throw new DraftRefused('draft refused: the pool kept changing under it — try again');
  const folder = folderOf(draft.id);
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
  const toDelete = [...(replaced ? [replaced.id] : []), ...evicted.map((d) => d.id)];
  for (const oldId of toDelete) await removeDraft(stores, oldId);
  await mirrorPool(stores);
  return { draft, ...(replaced ? { replaced: replaced.id } : {}), evicted: evicted.map((d) => d.id) };
}
