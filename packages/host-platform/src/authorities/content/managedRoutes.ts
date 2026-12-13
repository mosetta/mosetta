import { isReservedRoute } from '@mosetta/content/endpoints';
import { underFrozenRoute } from '@mosetta/content/paths';
import { parsePattern } from '@mosetta/core/internal';
import type { IContentEntityRecord } from '@mosetta/tenancy';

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

export function isManagedRoute(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || pattern.length > 2000 || !/^\/(?!\/)/.test(pattern)
    || /[\s\\#]/.test(pattern) || isReservedRoute(pattern)) return false;
  try {
    return !isReservedRoute(pathOf(pattern));
  } catch {
    // safe: invalid route expressions cannot enter the published manifest.
    return false;
  }
}

export function managedRouteConflicts(entities: readonly IContentEntityRecord[]): (pattern: string) => boolean {
  const keys = new Set<string>();
  const frozen: string[] = [];
  for (const entity of entities) {
    if (entity.kind !== 'pages') continue;
    const live = entity.versions.find((release) => release.rev === entity.liveRev)?.pattern;
    if (live && entity.locked) {
      try {
        frozen.push(pathOf(live));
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
    || frozen.some((route) => underFrozenRoute(pathOf(pattern), route));
}
