// THE FRAMEWORK ON A PAGE. Every block is built against some version of the framework's
// packages and names it in its graph (`deps/@mosetta/di@0.0.1`); a page must run ONE copy of each
// of them — two copies of the react binding are two sets of contexts, and a block of one never
// finds the providers of the other. Which copy is the page's RULE: `settings.versions.shared` of its
// root, over the default — every package of the `@mosetta/*` family a singleton at the HIGHEST
// version any graph of the page names. A block built with a newer framework (an update, an insert,
// the updater block) lifts the whole page to it; nothing outside the page's graphs is consulted.
//
// The rule is RESOLVED here, before anything reads the page: a wildcard (`@mosetta/*`) becomes a rule
// per package the page uses, `highest` becomes a version. The page leaves with that concrete rule —
// the browser's resolver and the isolate's linker remap every edge by it, as they always did — and
// with a catalog whose edges already lead where the rule says: the closure, the preloads, the
// integrities and the linked set are the aligned ones, computed by the very same functions.
import { withVariantSlots } from '@mosetta/runtime/variants';
import type { TPageVariants } from '@mosetta/runtime/variants';
import { compareVersions } from '@mosetta/content/versions';
import {
  depCdnPath,
  formatBlueprintRef,
  formatDepId,
  formatTileId,
  isDepId,
  parseBlueprintRef,
  parseDepId,
  parseTileId,
} from '@mosetta/runtime/naming';
import { canonicalDepSpecifier } from './router/closure';
import type { TDependencyGraph } from './router/closure';
import { byDepCdnOf, mosaicTileSlice, fullGraphOf } from './scriptEntries';
import type { ITileDescriptor, TTileDescriptors } from './scriptEntries';

interface IRule {
  readonly singleton?: boolean;
  /** a version, or `highest` — the highest any graph of the page names */
  readonly version?: string;
  readonly pin?: string;
}

type TShared = Readonly<Record<string, IRule>>;

/** what a page that says nothing about the framework gets: one copy of each package, the newest the page needs */
export const DEFAULT_SHARED: TShared = { '@mosetta/*': { singleton: true, version: 'highest' } };

const HIGHEST = 'highest';

/** a wildcard key (`@scope/*`) → the package prefix its packages share, or null */
const prefixOf = (key: string): string | null => (key.endsWith('/*') ? key.slice(0, -1) : null);

interface IVersioned {
  readonly settings?: { readonly versions?: { readonly shared?: TShared } & Record<string, unknown> } & Record<string, unknown>;
}

/** a page made to run one copy of each shared package: its rule resolved, its catalog's edges led by it */
export interface IAlignedPage<TDoc> {
  readonly doc: TDoc;
  readonly catalog: TTileDescriptors;
  readonly graph: TDependencyGraph;
}

/**
 * The page's rule resolved against the packages its graphs name. What the browser and the linker
 * get is the page's own rule, wildcards and `highest` taken out — and, for each package the page
 * actually has to SETTLE (its graphs name several versions, or the page pins another), a concrete
 * rule under the page's own key for it (or its normalized specifier). A page whose blocks agree
 * keeps its rule exactly as written: its neighbours, built alike, share the realm on a client-side
 * move. `remap` — each id of a settled package at another version → the rule's id.
 */
interface IWildcardRule {
  readonly prefix: string;
  readonly rule: IRule;
}

function collectPackageVersions(packageIds: Iterable<string>): Map<string, Map<string, Set<string>>> {
  const bySpec = new Map<string, Map<string, Set<string>>>();
  for (const id of packageIds) {
    const parsed = parseDepId(id);
    if (!parsed) continue;
    const spec = canonicalDepSpecifier(parsed);
    let byVer = bySpec.get(spec);
    if (!byVer) bySpec.set(spec, (byVer = new Map()));
    let rawIds = byVer.get(parsed.version);
    if (!rawIds) byVer.set(parsed.version, (rawIds = new Set()));
    rawIds.add(id);
  }
  return bySpec;
}

function stripHighestRules(rules: Record<string, IRule>): Record<string, IRule> {
  const resolved: Record<string, IRule> = {};
  for (const [key, rule] of Object.entries(rules)) {
    if (prefixOf(key)) continue;
    const { version, pin, ...rest } = rule;
    resolved[key] = { ...rest, ...(version && version !== HIGHEST ? { version } : {}), ...(pin && pin !== HIGHEST ? { pin } : {}) };
  }
  return resolved;
}

function settlePackageVersion(
  rule: IRule,
  byVer: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly version: string; readonly remaps: Array<readonly [string, string]> } | null {
  const wanted = rule.pin ?? rule.version;
  const seen = [...byVer.keys()];
  const version = wanted === HIGHEST ? seen.sort((a, b) => compareVersions(b, a))[0] : wanted;
  if (!version) return null;
  const targetByCdn = new Map<string, string>();
  for (const rawId of byVer.get(version) ?? []) {
    const cdn = depCdnPath(rawId);
    if (cdn && !targetByCdn.has(cdn)) targetByCdn.set(cdn, rawId);
  }
  const remaps: Array<readonly [string, string]> = [];
  for (const [ver, rawIds] of byVer) {
    if (ver === version) continue;
    for (const rawId of rawIds) {
      const parsed = parseDepId(rawId)!;
      const candidate = formatDepId(parsed.specifier, version);
      const cdn = depCdnPath(candidate);
      remaps.push([rawId, (cdn && targetByCdn.get(cdn)) ?? candidate]);
    }
  }
  return remaps.length ? { version, remaps } : null;
}

export function resolveRule(shared: TShared | undefined, packageIds: Iterable<string>): { shared: Record<string, IRule>; remap: Map<string, string> } {
  const rules: Record<string, IRule> = { ...DEFAULT_SHARED, ...(shared ?? {}) };
  const wildcards: IWildcardRule[] = Object.entries(rules).flatMap(([key, rule]) => {
    const prefix = prefixOf(key);
    return prefix ? [{ prefix, rule }] : [];
  });
  const ownKeyOf = new Map(Object.keys(rules).filter((key) => !prefixOf(key)).map((key) => [canonicalDepSpecifier(key), key]));
  const versions = collectPackageVersions(packageIds);
  const resolved = stripHighestRules(rules);
  const remap = new Map<string, string>();
  for (const [specifier, byVer] of versions) {
    const own = ownKeyOf.get(specifier);
    const wildcard = wildcards.find((w) => specifier.startsWith(w.prefix))?.rule;
    if (!own && !wildcard) continue;
    const rule: IRule = { ...(wildcard ?? {}), ...(own ? rules[own] : {}) };
    const outcome = settlePackageVersion(rule, byVer);
    if (!outcome) continue;
    for (const [fromId, toId] of outcome.remaps) remap.set(fromId, toId);
    const { version: _version, pin: _pin, ...rest } = rule;
    resolved[own ?? specifier] = { ...rest, version: outcome.version };
  }
  return { shared: resolved, remap };
}

/** the catalog with every edge led by the remaps — memoized per catalog and remap set */
const alignedCatalogs = new WeakMap<TTileDescriptors, Map<string, { catalog: TTileDescriptors; graph: TDependencyGraph }>>();

function alignedCatalog(catalog: TTileDescriptors, remap: ReadonlyMap<string, string>): { catalog: TTileDescriptors; graph: TDependencyGraph } {
  const key = JSON.stringify([...remap].sort());
  let byRemap = alignedCatalogs.get(catalog);
  if (!byRemap) alignedCatalogs.set(catalog, (byRemap = new Map()));
  const known = byRemap.get(key);
  if (known) return known;
  const byCdn = byDepCdnOf(catalog);
  const rewriteDep = (dep: string): string => {
    const mapped = remap.get(dep) ?? dep;
    if (mapped in catalog) return mapped;
    const cdn = depCdnPath(mapped);
    return (cdn && byCdn.get(cdn)) ?? mapped;
  };
  const led: Record<string, ITileDescriptor> = {};
  for (const [id, entity] of Object.entries(catalog)) {
    const dependencies = entity.dependencies?.map(rewriteDep);
    const lazyDependencies = entity.lazyDependencies?.map(rewriteDep);
    led[id] = dependencies || lazyDependencies
      ? { ...entity, ...(dependencies ? { dependencies } : {}), ...(lazyDependencies ? { lazyDependencies } : {}) }
      : entity;
  }
  const made = { catalog: led, graph: fullGraphOf(led) };
  byRemap.set(key, made);
  return made;
}

/** each catalog's tools, led to their latest — computed once per catalog */
const toolLeads = new WeakMap<TTileDescriptors, (reference: unknown) => unknown>();

/**
 * TOOLS are always their latest: a block of an INTERNAL distribution — the
 * editor's page root a page is rendered in (and so the server render's engine, its ssr facet), its
 * fallback — is no content of the page, and the page names it at whatever version it was created
 * with. `leadTool(reference)` answers the latest version of such a module the catalog has; any
 * other reference — every content block — as it is.
 */
export function toolLeadOf(catalog: TTileDescriptors): (reference: unknown) => unknown {
  const known = toolLeads.get(catalog);
  if (known) return known;
  const tools = new Set<string>();
  const latest = new Map<string, { version: string; id: string }>();
  for (const [id, entity] of Object.entries(catalog)) {
    const ref = (entity as { reference?: { type?: string; namespace?: string } }).reference;
    if (ref?.type === 'distribution' && (entity as { internal?: unknown }).internal === true && ref.namespace) tools.add(ref.namespace);
    const parsed = parseTileId(id);
    if (!parsed || parsed.version === 'live' || parsed.facet === 'distribution' || parsed.facet === 'prefab') continue;
    const key = `${parsed.pkg}\0${parsed.tile}\0${parsed.facet}`;
    const at = latest.get(key);
    if (!at || compareVersions(parsed.version, at.version) > 0) latest.set(key, { version: parsed.version, id });
  }
  const lead = (reference: unknown): unknown => {
    if (typeof reference !== 'string' || !tools.size) return reference;
    const parsed = parseBlueprintRef(reference);
    if (!parsed || parsed.version === 'live' || !tools.has(parsed.pkg)) return reference;
    const own = latest.get(`${parsed.pkg}\0${parsed.tile}\0${parsed.facet}`)?.id;
    if (own) return parseTileId(reference) ? own : formatBlueprintRef(parseTileId(own)!);
    if (parsed.facet === 'component') return reference;
    const comp = latest.get(`${parsed.pkg}\0${parsed.tile}\0component`)?.id;
    const compParsed = comp ? parseTileId(comp) : null;
    return compParsed ? formatTileId({ ...compParsed, facet: parsed.facet }) : reference;
  };
  toolLeads.set(catalog, lead);
  return lead;
}

/** the document with its tools — the root, its fallback, any tool block — at their latest */
export function withLatestTools<TDoc>(doc: TDoc, catalog: TTileDescriptors): TDoc {
  const lead = toolLeadOf(catalog);
  let changed = false;
  const visit = (node: Record<string, unknown>): Record<string, unknown> => {
    const reference = lead(node.reference);
    const fallback = 'fallback' in node ? lead(node.fallback) : undefined;
    const children = Array.isArray(node.children) ? (node.children as Record<string, unknown>[]).map(visit) : undefined;
    const same = reference === node.reference && fallback === node.fallback
      && (!children || children.every((child, i) => child === (node.children as unknown[])[i]));
    if (same) return node;
    changed = true;
    return { ...node, reference, ...('fallback' in node ? { fallback } : {}), ...(children ? { children } : {}) };
  };
  const led = visit(doc as unknown as Record<string, unknown>);
  return changed ? led as unknown as TDoc : doc;
}

/**
 * THE PAGE ALIGNED: its tools at their latest, its rule resolved against the packages its graphs
 * name, written on the render copy of its root (what the browser and the linker read), and the
 * catalog its closure is computed over, with the edges led by the rule. A page that needs no remap
 * keeps its catalog as it is.
 */
function collectSliceDepIds(slice: TTileDescriptors): Set<string> {
  const packageIds = new Set<string>();
  const addDeps = (deps?: readonly string[]) => {
    for (const dep of deps ?? []) if (isDepId(dep)) packageIds.add(dep);
  };
  for (const [id, entity] of Object.entries(slice)) {
    if (isDepId(id)) packageIds.add(id);
    addDeps(entity.dependencies);
    addDeps(entity.lazyDependencies);
  }
  return packageIds;
}

function alignDependencies<TDoc>(doc: TDoc, catalog: TTileDescriptors, graph: TDependencyGraph): IAlignedPage<TDoc> {
  const page = doc as unknown as IVersioned;
  const packageIds = collectSliceDepIds(mosaicTileSlice(doc, catalog));
  const { shared, remap } = resolveRule(page.settings?.versions?.shared, packageIds);
  const versions = { ...(page.settings?.versions ?? {}), shared };
  const aligned = { ...page, settings: { ...(page.settings ?? {}), versions } } as unknown as TDoc;
  if (!remap.size) return { doc: aligned, catalog, graph };
  return { doc: aligned, ...alignedCatalog(catalog, remap) };
}

export function alignPage<TDoc>(given: TDoc, catalog: TTileDescriptors, graph: TDependencyGraph = fullGraphOf(catalog)): IAlignedPage<TDoc> {
  return alignDependencies(withLatestTools(given, catalog), catalog, graph);
}

/** Refuse unselected children before they can influence dependency versions or extension slots. */
export function alignLivePage<TDoc>(
  given: TDoc, catalog: TTileDescriptors, options: { graph?: TDependencyGraph; variants?: TPageVariants } = {},
): IAlignedPage<TDoc> {
  const page = withLatestTools(given, catalog);
  const variants = options.variants;
  const selected = withVariantSlots(page, catalog, variants ?? {});
  const doc = variants ? { ...selected, variants } : selected;
  return alignDependencies(doc, catalog, options.graph ?? fullGraphOf(catalog));
}
