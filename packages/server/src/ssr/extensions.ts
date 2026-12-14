import { compareVersions } from '@mosetta/content/versions';
import { isValidExtensionName } from '@mosetta/core/internal';
import type { IDisabledExtension, IResolvedExtension, TExtensionSlotMap } from '@mosetta/core/internal';
import { formatTileId, isValidPackageName, parseBlueprintRef, parseTileId } from '@mosetta/runtime/naming';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import type { TOverrides } from '../previewOverride';
import { overriddenReference } from '../previewOverride';
import type { ITileDescriptor, TTileDescriptors } from '../scriptEntries';

/** Host-set header listing individually disabled palette extensions (JSON array of `IDisabledExtension`). */
export const DISABLED_EXTENSIONS_HEADER = 'x-mosetta-disabled-extensions';

function normalizedDisabledKey(entry: IDisabledExtension): string {
  return `${entry.source ?? ''}|${entry.palette}|${entry.kind}|${entry.name}`;
}

/** Parses and canonically sorts disabled extension entries from a request header. */
export function disabledExtensionsOf(headers: Headers): IDisabledExtension[] {
  const raw = headers.get(DISABLED_EXTENSIONS_HEADER);
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // fallback: malformed header is treated as empty list
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const unique = new Map<string, IDisabledExtension>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const { palette, kind, name, source } = item as Record<string, unknown>;
    if (typeof palette !== 'string' || !isValidPackageName(palette)) continue;
    if (kind !== 'slot' && kind !== 'point') continue;
    if (!isValidExtensionName(name)) continue;
    const clean: IDisabledExtension = typeof source === 'string' && source
      ? { palette, kind, name, source }
      : { palette, kind, name };
    unique.set(normalizedDisabledKey(clean), clean);
  }
  return [...unique.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}

/** Encodes disabled extension entries deterministically for `DISABLED_EXTENSIONS_HEADER`. */
export function encodeDisabledExtensions(entries: readonly IDisabledExtension[]): string {
  if (!entries.length) return '';
  const sorted = [...entries].sort((a, b) => normalizedDisabledKey(a).localeCompare(normalizedDisabledKey(b)));
  return JSON.stringify(sorted);
}

interface IPageWalkNode {
  readonly reference?: unknown;
  readonly children?: readonly IPageWalkNode[];
  readonly fallback?: unknown;
}

function canonicalRef(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const parsed = parseBlueprintRef(ref);
  return parsed ? formatTileId(parsed) : ref;
}

function collectDefinedSlots(refs: Iterable<string>, catalog: TTileDescriptors): Set<string> {
  const slots = new Set<string>();
  for (const ref of refs) {
    const id = canonicalRef(ref);
    if (!id) continue;
    const declared = catalog[id]?.definesSlots;
    if (!declared?.length) continue;
    for (const slot of declared) {
      if (isValidExtensionName(slot)) slots.add(slot);
    }
  }
  return slots;
}

function treeRefsOf(doc: unknown): Set<string> {
  const refs = new Set<string>();
  const walk = (node: IPageWalkNode | null | undefined): void => {
    if (!node || typeof node !== 'object') return;
    const ref = canonicalRef(node.reference);
    if (ref) refs.add(ref);
    const fb = canonicalRef(node.fallback);
    if (fb) refs.add(fb);
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc as IPageWalkNode);
  return refs;
}

function isSlotDisabled(options: {
  readonly disabledExtensions: readonly IDisabledExtension[];
  readonly pkg: string;
  readonly slot: string;
  readonly source: string;
}): boolean {
  const { disabledExtensions, pkg, slot, source } = options;
  return disabledExtensions.some((entry) => entry.kind === 'slot'
    && entry.palette === pkg
    && entry.name === slot
    && (!entry.source || entry.source === source));
}

function latestComponentCandidates(
  catalog: TTileDescriptors,
  overrides?: TOverrides,
): Map<string, { readonly entity: ITileDescriptor; readonly pkg: string; readonly version: string }> {
  const latest = new Map<string, { readonly entity: ITileDescriptor; readonly pkg: string; readonly version: string }>();
  for (const entity of Object.values(catalog)) {
    const parsed = parseTileId(entity.id);
    if (!parsed || parsed.facet !== 'component') continue;
    const key = `${parsed.pkg}/${parsed.tile}`;
    const prev = latest.get(key);
    if (!prev || compareVersions(parsed.version, prev.version) > 0) {
      latest.set(key, { entity, pkg: parsed.pkg, version: parsed.version });
    }
  }
  if (overrides) {
    for (const [key, item] of latest) {
      const overridden = overriddenReference(item.entity.id, overrides);
      if (overridden !== item.entity.id && catalog[overridden]) {
        const parsed = parseTileId(overridden);
        if (parsed) latest.set(key, { entity: catalog[overridden], pkg: parsed.pkg, version: parsed.version });
      }
    }
  }
  return latest;
}

function resolveSlotsForNames(
  definedSlots: ReadonlySet<string>,
  options: {
    readonly catalog: TTileDescriptors;
    readonly disabledDistributions?: readonly string[];
    readonly disabledExtensions?: readonly IDisabledExtension[];
    readonly overrides?: TOverrides;
  },
): TExtensionSlotMap {
  if (!definedSlots.size) return {};
  const disabledPkgs = new Set(options.disabledDistributions ?? []);
  const disabledExts = options.disabledExtensions ?? [];
  const buckets = new Map<string, IResolvedExtension[]>();

  for (const { entity, pkg } of latestComponentCandidates(options.catalog, options.overrides).values()) {
    const ext = entity.extendsSlot;
    if (!ext || !definedSlots.has(ext.target)) continue;
    if (disabledPkgs.has(pkg)) continue;
    const source = entity.provider ?? PRIMARY_TILE_HOST;
    if (isSlotDisabled({ disabledExtensions: disabledExts, pkg, slot: ext.target, source })) continue;
    const list = buckets.get(ext.target) ?? [];
    list.push({ reference: entity.id, palette: pkg, order: ext.order ?? 0 });
    buckets.set(ext.target, list);
  }

  const out: Record<string, readonly IResolvedExtension[]> = {};
  for (const [slot, list] of buckets) {
    list.sort((a, b) => (a.order - b.order) || a.palette.localeCompare(b.palette) || a.reference.localeCompare(b.reference));
    out[slot] = list;
  }
  return out;
}

/**
 * Resolves all active guest tiles for `<ExtensionSlot>` declarations present on `doc`.
 * Pure over the merged site catalog — never mutates the page blueprint.
 */
export function resolveSlotExtensions(options: {
  readonly doc: unknown;
  readonly catalog: TTileDescriptors;
  readonly disabledDistributions?: readonly string[];
  readonly disabledExtensions?: readonly IDisabledExtension[];
  readonly overrides?: TOverrides;
}): TExtensionSlotMap {
  const defined = collectDefinedSlots(treeRefsOf(options.doc), options.catalog);
  return resolveSlotsForNames(defined, options);
}

/** Flattens unique guest tile references from a resolved `TExtensionSlotMap`. */
export function extensionRefsOf(extensions: TExtensionSlotMap | undefined): string[] {
  if (!extensions || typeof extensions !== 'object') return [];
  const refs = new Set<string>();
  for (const entries of Object.values(extensions)) {
    for (const entry of entries ?? []) {
      if (typeof entry?.reference === 'string' && entry.reference) refs.add(entry.reference);
    }
  }
  return [...refs];
}

/** Collects guest tile references for all slots defined by any tile in `rootRefs` (used by `siteLineSet`). */
export function slotExtensionRefsForCatalog(options: {
  readonly rootRefs: readonly string[];
  readonly catalog: TTileDescriptors;
  readonly disabledDistributions?: readonly string[];
  readonly disabledExtensions?: readonly IDisabledExtension[];
}): string[] {
  const defined = collectDefinedSlots(options.rootRefs, options.catalog);
  return extensionRefsOf(resolveSlotsForNames(defined, options));
}
