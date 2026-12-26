import { isReservedRoute } from '@mosetta/content/endpoints';
import { underFrozenRoute } from '@mosetta/content/paths';
import { parsePattern } from '@mosetta/core/internal';
import type { IContentEntityRecord } from '@mosetta/tenancy';
import { isTrustedSystemPaletteSource } from '../../palettes/systemPaletteOwners';
import { WORKBENCH_EDITOR_SLOTS, WORKBENCH_RESERVED_SEGMENTS } from '../platform/platformWorkbenchSeed';
import { isReservedSiteRoute } from './reservedRoutes';

export function managedRouteKey(pattern: string): string {
  const { segments, query } = parsePattern(pattern);
  return JSON.stringify([
    segments.map((segment) => segment.kind === 'literal' ? [segment.kind, segment.text] : [segment.kind]),
    query.map((rule) => JSON.stringify(rule.kind === 'literal'
      ? [rule.key, rule.kind, rule.value] : [rule.key, rule.kind])).sort(),
  ]);
}

const pathOf = (pattern: string): string => '/' + parsePattern(pattern).segments.map((segment) => {
  if (segment.kind === 'literal') return segment.text;
  return segment.kind === 'rest' ? `{...${segment.name}}` : `{${segment.name}}`;
}).join('/');

/** True when `pattern` is a site-relative route without empty segments (`//`), whitespace, `#`, or `\`. */
export function isSafePageRoutePattern(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 2000 || /[\s\\#]/.test(pattern)) {
    return false;
  }
  const queryAt = pattern.indexOf('?');
  const pathPart = queryAt === -1 ? pattern : pattern.slice(0, queryAt);
  return pathPart.startsWith('/') && !pathPart.includes('//');
}

export function isManagedRoute(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || !isSafePageRoutePattern(pattern)
    || isReservedRoute(pattern) || isReservedSiteRoute(pattern)) return false;
  try {
    const normalized = pathOf(pattern);
    return !isReservedRoute(normalized) && !isReservedSiteRoute(normalized);
  } catch {
    // safe: invalid route expressions cannot enter the published manifest.
    return false;
  }
}

const EDITOR_ONLY_PATTERNS = new Set(
  [...WORKBENCH_EDITOR_SLOTS.values()].filter((pattern) => pattern !== '/workbench/{...rest}'),
);

/**
 * Decides whether `release` may occupy a route under the locked `/workbench/{...rest}` shell.
 * Core editor routes (`pages`, `prefabs`, `palettes`, `api`, `domains`, `secrets`, `scopes`,
 * `people`, `roles`, `memory`, `assistant`, `{kind}`, `{kind}/{name}`, `{...rest}`) remain
 * reserved for trusted `@mosetta/editor` releases; any other literal `/workbench/<slug>(/*)`
 * slot is open to any connected palette (first-party or external) once approved by the owner.
 */
function canOccupyWorkbenchSlot(
  pattern: string,
  release?: { readonly source?: string; readonly palette: string },
): boolean {
  let parsed: ReturnType<typeof parsePattern>;
  try {
    parsed = parsePattern(pattern);
  } catch {
    // safe: invalid route patterns cannot claim a workbench slot.
    return false;
  }
  if (parsed.query.length > 0 || parsed.segments.length < 2) return false;
  const [root, first] = parsed.segments;
  if (root?.kind !== 'literal' || root.text !== 'workbench') return false;
  if (EDITOR_ONLY_PATTERNS.has(pattern)) {
    return release?.palette === '@mosetta/editor' && isTrustedSystemPaletteSource(release.source, '@mosetta/editor');
  }
  if (first?.kind !== 'literal') return false;
  if (WORKBENCH_RESERVED_SEGMENTS.has(first.text)) return false;
  return Boolean(release?.palette);
}

export function managedRouteConflicts(
  entities: readonly IContentEntityRecord[],
  release?: { readonly source?: string; readonly palette: string },
): (pattern: string) => boolean {
  const keys = new Set<string>();
  const frozen: string[] = [];
  let shell: string | undefined;
  for (const entity of entities) {
    if (entity.kind !== 'pages') continue;
    const live = entity.versions.find((record) => record.rev === entity.liveRev)?.pattern;
    if (live && entity.locked) {
      try {
        if (entity.name === 'workbench' && (!entity.paletteOrigin || entity.paletteOrigin.palette === '@mosetta/editor') && live === '/workbench/{...rest}') shell = live;
        else frozen.push(pathOf(live));
      } catch {
        // fallback: legacy invalid routes still reserve their original spelling.
        frozen.push(live);
      }
    }
    for (const pattern of [live, ...entity.drafts.map((draft) => draft.pattern)]) {
      if (!pattern) continue;
      try {
        keys.add(managedRouteKey(pattern));
      } catch {
        // fallback: a legacy invalid draft pattern still reserves its exact spelling.
        keys.add(pattern);
      }
    }
  }
  return (pattern) => keys.has(pattern) || keys.has(managedRouteKey(pattern))
    || frozen.some((route) => underFrozenRoute(pathOf(pattern), route))
    || Boolean(shell && underFrozenRoute(pathOf(pattern), shell) && !canOccupyWorkbenchSlot(pattern, release));
}
