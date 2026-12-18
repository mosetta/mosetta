// A TILE PALETTE'S SOURCES on the platform: the palette as its author left it — every file of it,
// `package.json` and the lock included — kept as a line of SNAPSHOTS in the palette's own private
// code store, beside its code (`sources/`). Files lie by the hash of their bytes, so a snapshot that
// changes one file stores one file.
//
//   sources/head.json            the last snapshot, whole — written over exactly the copy read
//   sources/snapshots/<n>.json   previous heads, archived before the head can advance
//   sources/blobs/<sha256>       the files
//
// The head is where a write commits: two writers of one palette learn of each other (412), as two
// editors of one draft do, and the loser reads again. Text files only, within limits a palette of
// blocks never reaches.
import type { IPutMeta } from '@mosetta/stores';
import { HostPlatformUnavailableError } from '../errors';

/** the slice of a store the sources are kept in */
export interface ISourceStore {
  get(key: string): Promise<Response>;
  put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response>;
}

export interface ISnapshot {
  readonly n: number;
  /** the snapshot it was made from; null — the first */
  readonly base: number | null;
  readonly at: string;
  /** `<via>:<login>` of whoever made it */
  readonly by: string;
  /** what made it, when not an edit (`release 0.0.4`) */
  readonly note?: string;
  /** path → SHA-256 of its bytes (hex) */
  readonly files: Readonly<Record<string, string>>;
}

export const SOURCE_LIMITS = { files: 500, fileBytes: 256 * 1024 };

const headKey = (pkg?: string): string => (pkg ? `sources/${pkg}/head.json` : 'sources/head.json');
const snapshotKey = (n: number, pkg?: string): string => (pkg ? `sources/${pkg}/snapshots/${n}.json` : `sources/snapshots/${n}.json`);
const blobKey = (sha: string): string => `sources/blobs/${sha}`;
const JSON_TYPE = 'application/json; charset=utf-8';

/** why a path cannot be a palette's file, or null when it can */
export function sourcePathIssue(path: string): string | null {
  if (!path || path.length > 256) return 'a path of 1 to 256 characters';
  if (path.startsWith('/') || path.includes('\\')) return 'a relative path with forward slashes';
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return 'no empty, "." or ".." parts';
  if (parts[0] === 'node_modules' || parts[0] === 'dist' || parts[0] === '.git') return `${parts[0]}/ is not a palette's source`;
  return null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** the head — the last snapshot and the ETag a write goes over — or null: the palette has no sources yet */
export async function readHead(store: ISourceStore, pkg?: string): Promise<{ snapshot: ISnapshot; etag: string } | null> {
  const res = await store.get(headKey(pkg));
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new HostPlatformUnavailableError(`palette sources: reading the head failed (${res.status})`);
  }
  const etag = (res.headers.get('etag') ?? '').replace(/^W\//, '');
  if (!etag) {
    await res.body?.cancel();
    throw new HostPlatformUnavailableError('palette sources: the head has no ETag');
  }
  return { snapshot: (await res.json()) as ISnapshot, etag };
}

/** snapshot `n` — the head's when it is the head — or null */
export async function readSnapshot(store: ISourceStore, n: number, pkg?: string): Promise<ISnapshot | null> {
  const head = await readHead(store, pkg);
  if (head?.snapshot.n === n) return head.snapshot;
  const res = await store.get(snapshotKey(n, pkg));
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new HostPlatformUnavailableError(`palette sources: reading history failed (${res.status})`);
  }
  return (await res.json()) as ISnapshot;
}

/** a snapshot's files, by path, as text */
export async function filesOf(store: ISourceStore, snapshot: ISnapshot): Promise<Record<string, string>> {
  const entries = await Promise.all(Object.entries(snapshot.files).map(async ([path, sha]) => {
    const res = await store.get(blobKey(sha));
    if (!res.ok) throw new HostPlatformUnavailableError(`palette sources: ${path} (${sha}) is missing from the store (${res.status})`);
    return [path, decoder.decode(new Uint8Array(await res.arrayBuffer()))] as const;
  }));
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}

export interface IWriteInput {
  /** the snapshot the change was made over; null — over nothing (the palette's first) */
  readonly base: number | null;
  /** files written whole, by path */
  readonly write?: Readonly<Record<string, string>>;
  readonly remove?: readonly string[];
  readonly by: string;
  readonly note?: string;
  /** a first snapshot's files before the change (a new palette's template) */
  readonly start?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export type TWriteResult
  = | { readonly ok: true; readonly snapshot: ISnapshot }
  | { readonly ok: false; readonly code: 'BASE_MOVED' | 'BAD_SOURCES'; readonly message: string; readonly head?: number | null };

function baseMoved(head: number | null, base: number | null): TWriteResult {
  return { ok: false, code: 'BASE_MOVED', message: `the sources are at ${head ?? 'nothing'}, not ${base ?? 'nothing'} — read them again`, head };
}

interface IStagedSources {
  readonly files: Record<string, string>;
  readonly blobs: Map<string, Uint8Array>;
}

async function addStagedEntries(
  staged: IStagedSources,
  entries: Readonly<Record<string, string>> | undefined,
): Promise<string | null> {
  for (const [path, text] of Object.entries(entries ?? {})) {
    const issue = sourcePathIssue(path);
    if (issue) return `${path}: ${issue}`;
    if (typeof text !== 'string') return `${path}: a file is text`;
    const bytes = encoder.encode(text);
    if (bytes.byteLength > SOURCE_LIMITS.fileBytes) return `${path}: at most ${SOURCE_LIMITS.fileBytes} bytes`;
    const sha = await sha256Hex(bytes);
    staged.files[path] = sha;
    staged.blobs.set(sha, bytes);
  }
  return null;
}

async function stageSnapshotSources(
  head: { snapshot: ISnapshot; etag: string } | null,
  input: IWriteInput,
): Promise<{ readonly ok: true; readonly staged: IStagedSources } | { readonly ok: false; readonly message: string }> {
  const staged: IStagedSources = {
    files: { ...(head?.snapshot.files ?? {}) },
    blobs: new Map<string, Uint8Array>(),
  };
  if (!head) {
    const startIssue = await addStagedEntries(staged, input.start);
    if (startIssue) return { ok: false, message: startIssue };
  }
  for (const path of input.remove ?? []) delete staged.files[path];
  const writeIssue = await addStagedEntries(staged, input.write);
  if (writeIssue) return { ok: false, message: writeIssue };
  if (Object.keys(staged.files).length > SOURCE_LIMITS.files) {
    return { ok: false, message: `at most ${SOURCE_LIMITS.files} files` };
  }
  return { ok: true, staged };
}

async function persistBlobs(store: ISourceStore, blobs: ReadonlyMap<string, Uint8Array>): Promise<void> {
  // Serialize blob writes: RootCodeStore enforces one active Project I/O step per operation.
  for (const [sha, bytes] of blobs) {
    const res = await store.put(blobKey(sha), bytes, { contentType: 'application/octet-stream', ifNoneMatch: '*' });
    await res.body?.cancel();
    if (!res.ok && res.status !== 412) throw new HostPlatformUnavailableError(`palette sources: writing a file failed (${res.status})`);
  }
}

async function archiveHead(store: ISourceStore, snapshot: ISnapshot, pkg?: string): Promise<void> {
  const key = snapshotKey(snapshot.n, pkg);
  const body = JSON.stringify(snapshot, null, 2);
  const kept = await store.put(key, body, { contentType: JSON_TYPE, ifNoneMatch: '*' });
  await kept.body?.cancel();
  if (kept.ok) return;
  if (kept.status === 412) {
    const stored = await store.get(key);
    if (stored.ok) {
      if (JSON.stringify(await stored.json(), null, 2) === body) return;
    } else await stored.body?.cancel();
  }
  throw new HostPlatformUnavailableError(`palette sources: archiving revision ${snapshot.n} failed (${kept.status})`);
}

async function commitHead(store: ISourceStore, key: string, state: { snapshot: ISnapshot; etag: string | null }): Promise<boolean> {
  const committed = await store.put(key, JSON.stringify(state.snapshot, null, 2), {
    contentType: JSON_TYPE,
    ...(state.etag ? { ifMatch: state.etag } : { ifNoneMatch: '*' }),
  });
  await committed.body?.cancel();
  if (committed.status === 412) return false;
  if (!committed.ok) throw new HostPlatformUnavailableError(`palette sources: writing the head failed (${committed.status})`);
  return true;
}

/**
 * A new snapshot: `base` with `write` and `remove` applied. Refused when `base` is not the head any
 * more (somebody wrote meanwhile — read again), or when the files are not a palette's (a path, a
 * size, not text).
 */
export async function writeSnapshot(store: ISourceStore, input: IWriteInput, pkg?: string): Promise<TWriteResult> {
  const head = await readHead(store, pkg);
  const headN = head?.snapshot.n ?? null;
  if (headN !== input.base) return baseMoved(headN, input.base);
  const staged = await stageSnapshotSources(head, input);
  if (!staged.ok) return { ok: false, code: 'BAD_SOURCES', message: staged.message };
  // the new files lie before the snapshot naming them; one already there is the same bytes
  await persistBlobs(store, staged.staged.blobs);
  if (head) await archiveHead(store, head.snapshot, pkg);
  const snapshot: ISnapshot = {
    n: (headN ?? 0) + 1,
    base: headN,
    at: (input.now ?? new Date()).toISOString(),
    by: input.by,
    ...(input.note ? { note: input.note } : {}),
    files: Object.fromEntries(Object.entries(staged.staged.files).sort(([a], [b]) => a.localeCompare(b))),
  };
  if (!(await commitHead(store, headKey(pkg), { snapshot, etag: head?.etag ?? null }))) {
    const current = await readHead(store, pkg);
    return baseMoved(current?.snapshot.n ?? null, input.base);
  }
  return { ok: true, snapshot };
}
