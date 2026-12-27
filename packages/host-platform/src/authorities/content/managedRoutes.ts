import { isReservedRoute } from '@mosetta/content/endpoints';
import { underFrozenRoute } from '@mosetta/content/paths';
import { parsePattern, routeCollisionKey } from '@mosetta/core/internal';
import type { IContentEntityRecord } from '@mosetta/tenancy';
import { canonicalPaletteOwnerOf, isTrustedSystemPaletteSource } from '../../palettes/systemPaletteOwners';
import { isReservedSiteRoute } from './reservedRoutes';

export function managedRouteKey(pattern: string): string {
  parsePattern(pattern);
  return routeCollisionKey(pattern);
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

interface IManagedShell {
  readonly pattern: string;
  readonly prefix: string;
  readonly palette: string | null;
}

function detectManagedShell(entity: IContentEntityRecord, live: string): IManagedShell | null {
  const parsed = parsePattern(live);
  if (parsed.query.length > 0 || parsed.segments.length !== 2) return null;
  const [root, tail] = parsed.segments;
  if (root?.kind !== 'literal' || tail?.kind !== 'rest') return null;
  const palette = entity.paletteOrigin?.palette ?? (entity.name === root.text ? '@mosetta/editor' : null);
  return { pattern: pathOf(live), prefix: root.text, palette };
}

/**
 * Decides whether `release` may occupy a sub-route under a locked catch-all managed shell (`/<prefix>/{...rest}`):
 * - the shell's own palette (trusted if system palette) may claim any sub-route (literal or parameterized);
 * - any other connected palette may claim an unoccupied literal sub-route (`/<prefix>/<slug>(/*)` with no query).
 */
function canOccupyManagedShellSlot(
  pattern: string,
  shell: IManagedShell,
  release?: { readonly source?: string; readonly palette: string },
): boolean {
  if (!release?.palette) return false;
  let parsed: ReturnType<typeof parsePattern>;
  try {
    parsed = parsePattern(pattern);
  } catch {
    // safe: invalid route patterns cannot claim a managed shell slot.
    return false;
  }
  if (parsed.query.length > 0 || parsed.segments.length < 2) return false;
  const [root, first] = parsed.segments;
  if (root?.kind !== 'literal' || root.text !== shell.prefix) return false;
  const isShellOwner = shell.palette !== null && release.palette === shell.palette;
  if (isShellOwner) {
    if (canonicalPaletteOwnerOf(release.palette) && !isTrustedSystemPaletteSource(release.source, release.palette)) {
      return false;
    }
    return true;
  }
  return first?.kind === 'literal';
}

function isManagedShellWildcard(
  entity: IContentEntityRecord,
  live: string,
  shells: readonly IManagedShell[],
): boolean {
  const parsed = parsePattern(live);
  if (parsed.query.length > 0 || parsed.segments.length < 2) return false;
  const [root, ...rest] = parsed.segments;
  if (root?.kind !== 'literal' || rest.some((segment) => segment.kind === 'literal')) return false;
  const owner = entity.paletteOrigin?.palette ?? null;
  return shells.some((shell) => shell.prefix === root.text
    && shell.palette !== null
    && (owner === null || owner === shell.palette));
}

function collectRouteKeys(entity: IContentEntityRecord, live: string | null | undefined, keys: Set<string>): void {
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

export function managedRouteConflicts(
  entities: readonly IContentEntityRecord[],
  release?: { readonly source?: string; readonly palette: string },
): (pattern: string) => boolean {
  const keys = new Set<string>();
  const frozen: string[] = [];
  const shells: IManagedShell[] = [];
  const lockedPages: { readonly entity: IContentEntityRecord; readonly live: string }[] = [];
  for (const entity of entities) {
    if (entity.kind !== 'pages') continue;
    const live = entity.versions.find((record) => record.rev === entity.liveRev)?.pattern;
    if (live && entity.locked) lockedPages.push({ entity, live });
    collectRouteKeys(entity, live, keys);
  }
  const nonShellLocked: { readonly entity: IContentEntityRecord; readonly live: string }[] = [];
  for (const page of lockedPages) {
    try {
      const shell = detectManagedShell(page.entity, page.live);
      if (shell) shells.push(shell);
      else nonShellLocked.push(page);
    } catch {
      // fallback: legacy invalid routes still reserve their original spelling.
      frozen.push(page.live);
    }
  }
  for (const page of nonShellLocked) {
    // Parameterized catch-all routes owned by an existing shell (e.g. /workbench/{kind}) follow the shell's slot policy.
    if (!isManagedShellWildcard(page.entity, page.live, shells)) frozen.push(pathOf(page.live));
  }
  return (pattern) => keys.has(pattern) || keys.has(managedRouteKey(pattern))
    || frozen.some((route) => underFrozenRoute(pathOf(pattern), route))
    || shells.some((shell) => underFrozenRoute(pathOf(pattern), shell.pattern) && !canOccupyManagedShellSlot(pattern, shell, release));
}
