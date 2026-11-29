import { TContentKind, IContentMeta, TRevisionStatus } from './model';
import { META_FILE, publishedKey } from './paths';

/**
 * Revision rules at the TRUST BOUNDARY.
 *
 * Whoever owns the store must enforce them: action code comes from a distribution and carries no
 * trust. These checks used to live inside the dev provider (node, .mjs) — the rule had no home, a
 * prod provider would have to rewrite it. Now they are pure functions of this package, and store
 * implementations (dev worker over files, node provider, a future object store) are thin adapters
 * around them.
 *
 * Checking HERE does not replace the check in `ContentRepository` (isolate side): that one gives
 * the author sensible errors, this one gives the guarantee. Two checks on opposite sides of the
 * boundary are not duplication.
 */

const ENTITY = '[a-z][A-Za-z0-9]*';
const DRAFT = '[a-z0-9][a-z0-9-]{5,63}'; // mirrors DRAFT_ID_RE (kept inline: composed regexes)
const LIST_RE = /^(pages|prefabs)\/$/;
const META_RE = new RegExp(`^(pages|prefabs)/(${ENTITY})/(page|prefab)\\.json$`);
const VERSION_RE = new RegExp(`^(pages|prefabs)/(${ENTITY})/versions/([1-9][0-9]*)\\.json$`);
const DRAFT_RE = new RegExp(`^(pages|prefabs)/(${ENTITY})/drafts/(${DRAFT})\\.json$`);
const DRAFT_LIST_RE = new RegExp(`^(pages|prefabs)/(${ENTITY})/drafts/$`);
const ENTITY_RE = new RegExp(`^(pages|prefabs)/(${ENTITY})$`);

const REV_STATUSES = new Set<string>(['published', 'archived']);

/** published/archived are immutable — nothing may overwrite or delete them */
export const IMMUTABLE: ReadonlySet<string> = new Set(['published', 'archived']);

export type TContentTarget = { readonly kind: 'list'; readonly collection: TContentKind }
  | { readonly kind: 'meta'; readonly collection: TContentKind; readonly name: string; readonly rel: string }
  | { readonly kind: 'version'; readonly collection: TContentKind; readonly name: string; readonly rev: number; readonly rel: string }
  | { readonly kind: 'draft'; readonly collection: TContentKind; readonly name: string; readonly draftId: string; readonly rel: string }
  | { readonly kind: 'draftList'; readonly collection: TContentKind; readonly name: string }
  | { readonly kind: 'entity'; readonly collection: TContentKind; readonly name: string; readonly rel: string };

/** parse a content-channel path; `null` — the path is outside the channel and must not be served */
export function parseContentPath(rel: string): TContentTarget | null {
  if (rel.includes('..')) return null;
  const list = LIST_RE.exec(rel);
  if (list) return { kind: 'list', collection: list[1] as TContentKind };
  const meta = META_RE.exec(rel);
  if (meta) {
    const collection = meta[1] as TContentKind;
    // the meta file name must match the collection: pages/<x>/prefab.json is not a channel path
    if (META_FILE[collection] !== `${meta[3]}.json`) return null;
    return { kind: 'meta', collection, name: meta[2], rel };
  }
  const version = VERSION_RE.exec(rel);
  if (version) {
    return { kind: 'version', collection: version[1] as TContentKind, name: version[2], rev: Number(version[3]), rel };
  }
  const draft = DRAFT_RE.exec(rel);
  if (draft) {
    return { kind: 'draft', collection: draft[1] as TContentKind, name: draft[2], draftId: draft[3], rel };
  }
  const draftList = DRAFT_LIST_RE.exec(rel);
  if (draftList) return { kind: 'draftList', collection: draftList[1] as TContentKind, name: draftList[2] };
  const entity = ENTITY_RE.exec(rel);
  if (entity) return { kind: 'entity', collection: entity[1] as TContentKind, name: entity[2], rel };
  return null;
}

/**
 * Why the proposed draft write is illegal (or `null` when it is legal) — the OPTIMISTIC
 * CONCURRENCY gate. Every draft carries an integer `seq`; an accepted write must be the direct
 * successor of what is stored. A writer that fell behind (someone else saved meanwhile) breaks
 * the chain and is refused — the store answers 412, the editor answers fork-or-rollback.
 */
export function draftRejection(oldDoc: unknown, next: unknown): string | null {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return 'malformed draft';
  const seq = (next as { seq?: unknown }).seq;
  if (!Number.isInteger(seq) || (seq as number) < 1) return 'draft must carry an integer seq >= 1';
  if (!oldDoc || typeof oldDoc !== 'object') {
    return seq === 1 ? null : 'first write of a draft must carry seq 1';
  }
  const stored = (oldDoc as { seq?: unknown }).seq;
  if (!Number.isInteger(stored)) return null; // stored draft has no chain (hand-edited) — repairable
  return seq === (stored as number) + 1
    ? null
    : `draft seq ${seq as number} does not follow stored seq ${stored as number} (concurrent edit?)`;
}

function checkImmutableRevisions(
  oldVersions: Readonly<Record<string, TRevisionStatus>> | undefined,
  nextVersions: Readonly<Record<string, string>>,
): string | null {
  for (const [rev, status] of Object.entries(oldVersions ?? {})) {
    if (!IMMUTABLE.has(status)) continue;
    const nextStatus = nextVersions[rev];
    if (!nextStatus) return `immutable revision ${rev} cannot be removed`;
    if (status === 'archived' && nextStatus !== 'archived') return `archived revision ${rev} cannot be re-published`;
  }
  return null;
}

/**
 * Why the proposed meta is illegal (or `null` when it is legal). Immutable revisions must survive
 * any rewrite: they cannot be removed, turned back into drafts, or re-published; `live` must point
 * at the single published revision.
 */
export function metaRejection(oldMeta: IContentMeta | null, next: unknown): string | null {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return 'malformed meta';
  const meta = next as { live?: unknown; versions?: unknown };
  if (meta.live !== null && !Number.isInteger(meta.live)) return 'malformed meta: live must be an int or null';
  if (!meta.versions || typeof meta.versions !== 'object' || Array.isArray(meta.versions)) {
    return 'malformed meta: versions map required';
  }
  const entries = Object.entries(meta.versions as Record<string, unknown>);
  if (entries.some(([rev, s]) => !/^[1-9][0-9]*$/.test(rev) || typeof s !== 'string' || !REV_STATUSES.has(s))) {
    return 'malformed meta: bad revision entry';
  }
  const published = entries.filter(([, s]) => s === 'published');
  if (published.length > 1) return 'more than one published revision';
  const expectedLive = published.length === 1 ? Number(published[0][0]) : null;
  if (meta.live !== expectedLive) return 'live must point at the published revision';
  return checkImmutableRevisions(oldMeta?.versions, meta.versions as Record<string, string>);
}

/** revision status per the meta (for immutability checks and serving published documents) */
export function statusOf(meta: IContentMeta | null, rev: number): TRevisionStatus | null {
  return meta?.versions?.[String(rev)] ?? null;
}

/**
 * Route table from published pages: the key carries the pattern, name and revision.
 * Input is the already-read meta and live-revision document; reading is the store adapter's job.
 */
export function publishedKeysFrom(
  entities: readonly { name: string; meta: IContentMeta | null; doc: { pattern?: unknown } | null }[],
): string[] {
  const keys: string[] = [];
  for (const { name, meta, doc } of entities) {
    if (!meta || typeof meta.live !== 'number' || !doc || typeof doc.pattern !== 'string') continue;
    keys.push(publishedKey({ pattern: doc.pattern, name, rev: meta.live }));
  }
  return keys.sort();
}
