// THE VERSIONS the catalog holds: every version of a distribution deployed stays in it,
// a page names its blocks exactly, and the editor offers the latest by default. Plain logic over
// the catalog's entries — the picker, the Distributions tab, the tree's marks and the updates
// window all read it.
import { compareVersions, versionOfReference, withVersion } from '@mosetta/content';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { namespaceOfReference } from '@mosetta/content/units';
import { parseBlueprintRef } from '@mosetta/runtime/naming';

/** a block that has a newer version: where it is, and where it would go */
export interface IUpgrade {
  /** the reference as the page names it */
  readonly from: string;
  /** the same block at the latest version that has it */
  readonly to: string;
  readonly namespace: string;
  readonly name: string;
  readonly fromVersion: string;
  readonly toVersion: string;
}

/** where a placed block comes from: its distribution and the version the page names */
export interface IPlacedVersion {
  readonly namespace: string;
  readonly version: string;
  /** the latest version that has the block, when it is newer than the placed one */
  readonly newer: string | null;
}

/** what a version of a distribution says changed */
export interface IVersionChanges {
  readonly version: string;
  readonly changes: string;
}

export interface ICatalogVersions {
  /** every palette namespace known to the catalog */
  namespaces(): readonly string[];
  /** the versions of a namespace's distribution, the latest first */
  versions(namespace: string): readonly string[];
  /** the latest version of a namespace, or undefined for one the catalog does not know */
  latest(namespace: string): string | undefined;
  /** the distribution's own entry at a version (its title, icon, what changed) */
  distribution(namespace: string, version: string): IDistributionEntry | undefined;
  /** the newer version of the block a reference names, or null — the latest, or a prefab */
  upgradeOf(reference: string): IUpgrade | null;
  /** what each version after `from` up to `to` says it changed, oldest first */
  changesBetween(namespace: string, from: string, to: string): readonly IVersionChanges[];
  /**
   * the distribution and version a placed block names, or null — a prefab is live (no version),
   * and a tool's block (the editor's page root) always runs at its latest, whatever the page names
   */
  placedAt(reference: string): IPlacedVersion | null;
  /**
   * a TOOL's block (of an internal distribution — the editor's page root, its fallback) at the
   * latest version the catalog has, the way the server renders it; any other reference as it is
   */
  leadTool(reference: string): string;
}

export function catalogVersions(components: readonly ICatalogEntry[], distributions: readonly IDistributionEntry[]): ICatalogVersions {
  const byNamespace = new Map<string, Set<string>>();
  // a block's versions, by namespace and name: a block may come into a distribution later, or leave it
  const byBlock = new Map<string, Set<string>>();
  for (const entry of components) {
    const { namespace, name, version } = entry.reference;
    byNamespace.set(namespace, (byNamespace.get(namespace) ?? new Set()).add(version));
    byBlock.set(`${namespace}/${name}`, (byBlock.get(`${namespace}/${name}`) ?? new Set()).add(version));
  }
  for (const d of distributions) byNamespace.set(d.namespace, (byNamespace.get(d.namespace) ?? new Set()).add(d.version));
  const sorted = (versions: Set<string> | undefined) => [...(versions ?? [])].sort((a, b) => compareVersions(b, a));
  const same = (a: string, b: string) => compareVersions(a, b) === 0;
  const upgradeOf = (reference: string): IUpgrade | null => {
    const parsed = parseBlueprintRef(reference);
    if (!parsed || parsed.version === 'live' || parsed.facet !== 'component') return null;
    const { pkg: namespace, tile: name, version: fromVersion } = parsed;
    const toVersion = sorted(byBlock.get(`${namespace}/${name}`))[0];
    if (!toVersion || compareVersions(toVersion, fromVersion) <= 0) return null;
    return { from: reference, to: withVersion(reference, toVersion), namespace, name, fromVersion, toVersion };
  };

  return {
    namespaces: () => [...byNamespace.keys()],
    versions: (namespace) => sorted(byNamespace.get(namespace)),
    latest: (namespace) => sorted(byNamespace.get(namespace))[0],
    distribution: (namespace, version) => distributions.find((d) => d.namespace === namespace && same(d.version, version)),
    upgradeOf,
    changesBetween(namespace, from, to) {
      return distributions
        .filter((d) => d.namespace === namespace && compareVersions(d.version, from) > 0 && compareVersions(d.version, to) <= 0)
        .sort((a, b) => compareVersions(a.version, b.version))
        .flatMap((d) => (d.changes ? [{ version: d.version, changes: d.changes }] : []));
    },
    leadTool(reference) {
      const namespace = namespaceOfReference(reference);
      if (!namespace || !distributions.some((d) => d.namespace === namespace && d.internal === true)) return reference;
      return upgradeOf(reference)?.to ?? reference;
    },
    placedAt(reference) {
      const namespace = namespaceOfReference(reference);
      const version = versionOfReference(reference);
      if (!namespace || !version) return null;
      if (distributions.some((d) => d.namespace === namespace && d.internal === true)) return null;
      return { namespace, version, newer: upgradeOf(reference)?.toVersion ?? null };
    },
  };
}
