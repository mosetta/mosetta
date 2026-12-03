import type { TTileFacet } from '../naming.mjs';

export const MOSETTA_EXPORT_CONDITIONS = [
  'mosetta:component',
  'mosetta:editor',
  'mosetta:server',
  'mosetta:script',
  'mosetta:styles',
  'mosetta:settings',
  'mosetta:events',
  'mosetta:ssr',
] as const;

export type TExportTileFacet = TTileFacet | 'router';
export type TMosettaExportCondition = (typeof MOSETTA_EXPORT_CONDITIONS)[number];
export type TTileExportTarget = string | Readonly<Record<string, unknown>>;

export interface ITileFacetFileMatch {
  readonly facet: TExportTileFacet;
  readonly stem: string;
}

export interface IDiscoveredTileExport {
  readonly tile: string;
  readonly facets: Readonly<Partial<Record<TExportTileFacet, string>>>;
  readonly explicit: boolean;
}

export interface IWildcardTileExport {
  readonly keyPattern: string;
  readonly target: TTileExportTarget;
}

export interface IClassifiedPackageExports {
  readonly entries: readonly IDiscoveredTileExport[];
  readonly wildcards: readonly IWildcardTileExport[];
  readonly blocked: ReadonlySet<string>;
  readonly ignored: readonly string[];
  readonly hasRouter: boolean;
}

const CODE_FACET_RE = /^(.+)\.(component|editor|server|script|settings|events|ssr|router)\.(?:ts|tsx|mts|cts|js|mjs|jsx)$/;
const STYLES_FACET_RE = /^(.+)\.styles\.css$/;
const PRIMARY_FACETS: ReadonlySet<TExportTileFacet> = new Set(['component', 'script', 'server', 'editor', 'router']);
const CONDITION_TO_FACET: ReadonlyMap<string, TExportTileFacet> = new Map([
  ['mosetta:component', 'component'],
  ['mosetta:editor', 'editor'],
  ['mosetta:server', 'server'],
  ['mosetta:script', 'script'],
  ['mosetta:styles', 'styles'],
  ['mosetta:settings', 'settings'],
  ['mosetta:events', 'events'],
  ['mosetta:ssr', 'ssr'],
  ['mosetta:router', 'router'],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Match a file path or name against conventional tile facet suffixes (`<stem>.<facet>.<ext>` or `<stem>.styles.css`). */
export function isTileFacetFile(filePath: string): ITileFacetFileMatch | null {
  if (typeof filePath !== 'string' || !filePath) return null;
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const code = CODE_FACET_RE.exec(base);
  if (code) {
    return { stem: code[1], facet: code[2] as TExportTileFacet };
  }
  const styles = STYLES_FACET_RE.exec(base);
  if (styles) {
    return { stem: styles[1], facet: 'styles' };
  }
  return null;
}

function tileNameFromExportKey(key: string): string | null {
  if (key === '.') return 'index';
  if (!key.startsWith('./') || key.length <= 2) return null;
  const tile = key.slice(2);
  if (tile.startsWith('/') || tile.endsWith('/') || tile.includes('//') || tile.includes('..')) return null;
  return tile;
}

function extractConditionalFacets(target: Record<string, unknown>): Partial<Record<TExportTileFacet, string>> | null {
  const facets: Partial<Record<TExportTileFacet, string>> = {};
  let hasMosettaCondition = false;
  for (const [cond, facet] of CONDITION_TO_FACET) {
    const val = target[cond];
    if (typeof val === 'string' && val.length > 0) {
      facets[facet] = val;
      hasMosettaCondition = true;
    }
  }
  if (!hasMosettaCondition) return null;
  if (typeof target.default === 'string') {
    const fallback = isTileFacetFile(target.default);
    if (fallback && PRIMARY_FACETS.has(fallback.facet) && !facets[fallback.facet]) {
      facets[fallback.facet] = target.default;
    }
  }
  return facets;
}

function extractStringTarget(target: unknown): string | null {
  if (typeof target === 'string') return target;
  if (isPlainObject(target) && typeof target.default === 'string') return target.default;
  return null;
}

function isWildcardTarget(target: unknown): target is TTileExportTarget {
  if (typeof target === 'string') return target.includes('*');
  if (!isPlainObject(target)) return false;
  return Object.values(target).some((v) => typeof v === 'string' && v.includes('*'));
}

function isWildcardRouter(target: TTileExportTarget): boolean {
  if (typeof target === 'string') {
    return isTileFacetFile(target)?.facet === 'router';
  }
  if (typeof target['mosetta:router'] === 'string' && target['mosetta:router'].length > 0) {
    return true;
  }
  return typeof target.default === 'string' && isTileFacetFile(target.default)?.facet === 'router';
}

/**
 * Classify `package.json#exports` into explicit tile entries (Form 1 & Form 2),
 * wildcard patterns (Form 3), blocked (`null`) entries, and non-tile exports (Form 4).
 */
export function classifyPackageExports(exportsField: unknown): IClassifiedPackageExports {
  const entries: IDiscoveredTileExport[] = [];
  const wildcards: IWildcardTileExport[] = [];
  const blocked = new Set<string>();
  const ignored: string[] = [];

  if (!isPlainObject(exportsField)) {
    return { entries, wildcards, blocked, ignored, hasRouter: false };
  }

  for (const [key, target] of Object.entries(exportsField)) {
    if (target === null) {
      blocked.add(key);
      continue;
    }
    if (key.includes('*')) {
      if (key.startsWith('./') && isWildcardTarget(target)) {
        wildcards.push({ keyPattern: key, target });
      } else {
        ignored.push(key);
      }
      continue;
    }
    const tile = tileNameFromExportKey(key);
    if (!tile) {
      ignored.push(key);
      continue;
    }
    if (isPlainObject(target)) {
      const conditional = extractConditionalFacets(target);
      if (conditional) {
        entries.push({ tile, facets: conditional, explicit: true });
        continue;
      }
    }
    const strTarget = extractStringTarget(target);
    const matched = strTarget ? isTileFacetFile(strTarget) : null;
    if (strTarget && matched && PRIMARY_FACETS.has(matched.facet)) {
      entries.push({ tile, facets: { [matched.facet]: strTarget }, explicit: true });
    } else {
      ignored.push(key);
    }
  }

  const hasRouter = entries.some((entry) => Boolean(entry.facets.router))
    || wildcards.some((wc) => isWildcardRouter(wc.target));

  return { entries, wildcards, blocked, ignored, hasRouter };
}
