// Source-folder layout of a revisioned entity. Single source of truth for transport paths.
import { splitPath } from '@mosetta/core/internal';
import { ENTITY_NAME_RE } from './model';
import type { TContentKind } from './model';

export const META_FILE: Record<TContentKind, string> = { pages: 'page.json', prefabs: 'prefab.json' };

export const metaPath = (kind: TContentKind, name: string): string => `${kind}/${name}/${META_FILE[kind]}`;

export const versionPath = (kind: TContentKind, name: string, rev: number): string => `${kind}/${name}/versions/${rev}.json`;

export const draftPath = (kind: TContentKind, name: string, id: string): string => `${kind}/${name}/drafts/${id}.json`;

/** trailing slash = "list draft ids of this entity" for the transport */
export const draftsPrefix = (kind: TContentKind, name: string): string => `${kind}/${name}/drafts/`;

/** the whole entity folder — DELETE target for removing an entity with its full history */
export const entityPath = (kind: TContentKind, name: string): string => `${kind}/${name}`;

/** trailing slash = "list entity names of this kind" for the transport */
export const listPrefix = (kind: TContentKind): string => `${kind}/`;

export const PUBLISHED_PREFIX = 'pages/published/';
export const GONE_PREFIX = 'pages/gone/';
export const GENERATION_PATH = 'generation.json';
export const ICON_PATH = 'icon.json';

export const iconDataPath = (tag: string): string => `icons/${tag}.json`;

export const goneKey = (pattern: string): string => `${GONE_PREFIX}${encodeURIComponent(pattern)}`;

export function parseGoneKey(key: string): string | null {
  try {
    const pattern = decodeURIComponent(key);
    return pattern.startsWith('/') ? pattern : null;
  } catch {
    // fallback: broken URI encoding is treated as an invalid gone-route key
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

const REST_SEGMENT_RE = /^\{\.\.\.[^}]*\}$/;
const PARAM_SEGMENT_RE = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;

function segmentCoversFrozen(candidateSeg: string, frozenSeg: string): boolean {
  if (candidateSeg === frozenSeg) return true;
  return PARAM_SEGMENT_RE.test(frozenSeg) && !REST_SEGMENT_RE.test(candidateSeg);
}

/** Whether a route would take addresses that belong to a FROZEN page's route. */
export function underFrozenRoute(candidate: string, frozen: string): boolean {
  const candSegs = splitPath(candidate.split('?')[0]);
  const frozenSegs = splitPath(frozen.split('?')[0]);
  const hasRestTail = frozenSegs.length > 0 && REST_SEGMENT_RE.test(frozenSegs[frozenSegs.length - 1]);
  if (!hasRestTail) {
    return candSegs.length === frozenSegs.length && frozenSegs.every((seg, i) => segmentCoversFrozen(candSegs[i], seg));
  }
  const baseSegs = frozenSegs.slice(0, -1);
  return candSegs.length >= baseSegs.length && baseSegs.every((seg, i) => segmentCoversFrozen(candSegs[i], seg));
}

export const publishedKey = ({ pattern, name, rev }: IPublishedRoute): string => `${encodeURIComponent(pattern)}~${name}~${rev}`;

export function parsePublishedKey(key: string): IPublishedRoute | null {
  const parts = key.split('~');
  if (parts.length !== 3) return null;
  const rev = Number(parts[2]);
  if (!Number.isInteger(rev) || rev <= 0 || !ENTITY_NAME_RE.test(parts[1])) return null;
  try {
    return { pattern: decodeURIComponent(parts[0]), name: parts[1], rev };
  } catch {
    // fallback: broken URI encoding means the entry is not a valid published route
    return null;
  }
}

/** The PUBLISHED-revision document in the public content zone. */
export const publishedDocPath = (name: string, rev: number): string => `pages/${name}/${rev}.json`;

/** listing order matters ("first page" fallback) — do not depend on store traversal order */
export const sortRoutes = (routes: readonly IPublishedRoute[]): IPublishedRoute[] => [...routes].sort((a, b) => (a.pattern === b.pattern ? a.name.localeCompare(b.name) : a.pattern.localeCompare(b.pattern)));
