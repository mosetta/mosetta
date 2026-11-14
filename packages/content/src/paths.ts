// Source-folder layout of a revisioned entity. Single source of truth for the transport
// paths — the node provider mirrors these shapes with plain regexes (it cannot import TS at runtime).
//
//   pages/<name>/page.json            prefabs/<name>/prefab.json     ← meta
//   pages/<name>/versions/<rev>.json  prefabs/<name>/versions/<rev>.json   ← published/archived only
//   pages/<name>/drafts/<id>.json     prefabs/<name>/drafts/<id>.json      ← working copies
import { ContentKind, ENTITY_NAME_RE } from './model';

export const META_FILE: Record<ContentKind, string> = { pages: 'page.json', prefabs: 'prefab.json' };

export const metaPath = (kind: ContentKind, name: string) => `${kind}/${name}/${META_FILE[kind]}`;

export const versionPath = (kind: ContentKind, name: string, rev: number) => `${kind}/${name}/versions/${rev}.json`;

export const draftPath = (kind: ContentKind, name: string, id: string) => `${kind}/${name}/drafts/${id}.json`;

/** trailing slash = "list draft ids of this entity" for the transport */
export const draftsPrefix = (kind: ContentKind, name: string) => `${kind}/${name}/drafts/`;

/** the whole entity folder — DELETE target for removing an entity with its full history */
export const entityPath = (kind: ContentKind, name: string) => `${kind}/${name}`;

/** trailing slash = "list entity names of this kind" for the transport */
export const listPrefix = (kind: ContentKind) => `${kind}/`;

// ---- published pages: the route lives in the KEY --------------------------------------------
//
// The route table is a LISTING of published pages, not an index: an index would have to be
// updated on every publish and would need concurrent-publish race handling, while a listing needs
// no maintenance at all. So the listing alone can answer "which URL is which page", the route is
// encoded into the entry name:
//
//   pages/published/<encodeURIComponent(pattern)>~<name>~<rev>
//
// `~` never appears in `encodeURIComponent` output, entity names match `^[a-z][A-Za-z0-9]*$`,
// the revision is an integer: parsing is unambiguous. The prod store puts such an entry on
// publish (an empty marker object); the dev provider owns the disk and derives the same listing
// from the metas.

export const PUBLISHED_PREFIX = 'pages/published/';

/**
 * GONE markers: `pages/gone/<encoded pattern>` — a route whose page was deleted while live. The
 * site answers such an address 410 Gone (a search engine drops it at once, where a 404 is
 * retried for weeks). Written when a live page is deleted, removed when a page is published at
 * the route again; kept forever otherwise.
 */
export const GONE_PREFIX = 'pages/gone/';

/**
 * The GENERATION MARKER: rewritten by every publish and deletion — whatever changes what the live
 * site shows. A reader keeps what it read of the live site (the route table, the config, the
 * prefabs) while the marker stays the same: one conditional request instead of re-reading it all.
 * A store that keeps none (dev) is read anew on every request.
 */
export const GENERATION_PATH = 'generation.json';

/**
 * The site's ICON (siteIcon.ts): which picture its pages wear — a pointer, read with the rest of what
 * the live site is — and the picture itself beside it, by its tag.
 */
export const ICON_PATH = 'icon.json';

export const iconDataPath = (tag: string): string => `icons/${tag}.json`;

export const goneKey = (pattern: string): string => `${GONE_PREFIX}${encodeURIComponent(pattern)}`;

export function parseGoneKey(key: string): string | null {
  try {
    const pattern = decodeURIComponent(key);
    return pattern.startsWith('/') ? pattern : null;
  } catch {
    return null;
  }
}

/** the project's content config: the languages, the namespace */
export const CONFIG_PATH = 'config.json';

/** a listing entry: everything route matching needs — no document read required */
export interface IPublishedRoute {
  readonly pattern: string;
  readonly name: string;
  readonly rev: number;
}

/**
 * Whether a route would take addresses that belong to a FROZEN page's route. A frozen page that
 * answers for a whole subtree (`/workbench/{...rest}` — the workbench shell) owns everything
 * under its base: a literal beats a rest in the route table, so a page published at `/workbench/pages`
 * would stand in front of the shell's own address. A frozen route without a tail owns itself
 * alone. The candidate's query requirements do not matter: the path is what collides.
 */
export function underFrozenRoute(candidate: string, frozen: string): boolean {
  const path = candidate.split('?')[0];
  const tail = /\/\{\.\.\.[^}]*\}$/.exec(frozen);
  if (!tail) return path === frozen;
  const base = frozen.slice(0, tail.index) || '/';
  return path === base || path === frozen || path.startsWith(base === '/' ? '/' : `${base}/`);
}

export const publishedKey = ({ pattern, name, rev }: IPublishedRoute) => `${encodeURIComponent(pattern)}~${name}~${rev}`;

export function parsePublishedKey(key: string): IPublishedRoute | null {
  const parts = key.split('~');
  if (parts.length !== 3) return null;
  const rev = Number(parts[2]);
  if (!Number.isInteger(rev) || rev <= 0 || !ENTITY_NAME_RE.test(parts[1])) return null;
  try {
    return { pattern: decodeURIComponent(parts[0]), name: parts[1], rev };
  } catch {
    return null; // broken encoding — the entry is not a route
  }
}

/**
 * The PUBLISHED-revision document in the public content zone. The key carries the revision and
 * published/archived revisions are immutable — so the response is cacheable forever.
 */
export const publishedDocPath = (name: string, rev: number) => `pages/${name}/${rev}.json`;

/** listing order matters ("first page" fallback) — do not depend on store traversal order */
export const sortRoutes = (routes: readonly IPublishedRoute[]): IPublishedRoute[] => [...routes].sort((a, b) => (a.pattern === b.pattern ? a.name.localeCompare(b.name) : a.pattern.localeCompare(b.pattern)));
