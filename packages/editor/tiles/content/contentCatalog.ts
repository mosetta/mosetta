// The site's tile catalog: reads three-tier tile host catalogs (`index.json` + `<pkg>@<ver>/manifest.json`),
// lazily loads `<tileBase>.component.json` settings schemas on demand, and reads palette draft pools.
import {
  compareVersions,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  IModuleDescriptor,
  prefabReference,
} from '@mosetta/content';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import { mergeTileHosts } from '@mosetta/core/internal';
import { extractPackageVersionsFromRefs } from '@mosetta/runtime/catalog';
import { parseBlueprintRef, tileArtifactPath } from '@mosetta/runtime/naming';
import { DiService, SingleDiToken } from '@mosetta/di';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, SITE_TOKEN, TILE_HOSTS_TOKEN } from '@mosetta/server-action/server';
import type { ITileHostBase } from '@mosetta/server-action/server';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import { loadGroupedDraftPools, loadHostThreeTierCatalog } from './contentCatalogLoaders';
import type { TManifestCache } from './contentCatalogLoaders';
import type { IPaletteDrafts, IPaletteRoles } from './contentCommon';

export const CATALOG_TOKEN = new SingleDiToken<CatalogService>('@mosetta/editor/catalog');

const facetKey = (d: IModuleDescriptor): string => `${d.reference.namespace}/${d.reference.name}/${d.reference.version}`;
const withSlash = (base: string): string => (base.endsWith('/') ? base : `${base}/`);
const nonEmptyText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function catalogFetch(site: ISiteOfCall | undefined): typeof fetch {
  const fallback = fetch.bind(globalThis);
  if (!site) return fallback;
  const mirror = `${site.origin}/__mosetta__/external-code/`;
  // The host can serve its own pinned catalog without a same-zone network subrequest.
  return (input, init) => typeof input === 'string' && input.startsWith(mirror)
    ? site.fetch(input.slice(site.origin.length), init) : fallback(input, init);
}

/**
 * Loads and merges tile host descriptors, distributions, library prefabs, and palette draft pools
 * for the visual editor and content tools.
 */
@DiService(CATALOG_TOKEN)
export class CatalogService {
  /** the site's tile hosts, the primary first */
  private readonly hosts: readonly ITileHostBase[];

  private readonly fetchImpl: typeof fetch;

  private readonly manifestCache: TManifestCache = new Map();

  private readonly settingsCache = new Map<string, Promise<unknown>>();

  private readonly descriptorsByKey = new Map<string, Promise<IModuleDescriptor[]>>();

  constructor(
    @DiInject(TILE_HOSTS_TOKEN)
    hosts: readonly ITileHostBase[],
    @DiInject(SITE_TOKEN) site?: ISiteOfCall,
  ) {
    this.hosts = hosts.map((host) => ({ ...host, publicBase: withSlash(host.publicBase) }));
    this.fetchImpl = catalogFetch(site);
  }

  /**
   * Every tile the site may place, merged by the factory's own rule. Reads `index.json` + latest
   * release manifests (plus any older versions explicitly requested via `refs`).
   */
  descriptors(refs?: readonly string[]): Promise<IModuleDescriptor[]> {
    const cacheKey = refs?.length ? [...new Set(refs)].sort().join('\0') : '';
    let work = this.descriptorsByKey.get(cacheKey);
    if (!work) {
      work = this.loadDescriptors(refs);
      this.descriptorsByKey.set(cacheKey, work);
      work.catch(() => {
        if (this.descriptorsByKey.get(cacheKey) === work) this.descriptorsByKey.delete(cacheKey);
      });
    }
    return work;
  }

  private async loadDescriptors(refs?: readonly string[]): Promise<IModuleDescriptor[]> {
    const needed = refs?.length ? extractPackageVersionsFromRefs(refs) : null;
    const parts = await Promise.all(this.hosts.map((host, index) => loadHostThreeTierCatalog({
      host, index, needed, fetchImpl: this.fetchImpl, manifestCache: this.manifestCache,
    })));
    const merged = mergeTileHosts(parts);
    for (const warning of merged.warnings) console.warn(`[mosetta editor] ${warning}`);
    return [...merged.public.entities];
  }

  /** Lazily loads `<tileBase>.component.json` settings schemas for the requested block references. */
  async componentSettings(refs?: readonly string[]): Promise<ICatalogSettingsEntry[]> {
    const descriptors = await this.descriptors(refs);
    const wantedCanon = new Set<string>();
    for (const ref of refs ?? []) {
      wantedCanon.add(ref);
      const parsed = parseBlueprintRef(ref);
      if (parsed) wantedCanon.add(`${parsed.pkg}@${parsed.version}/${parsed.tile}/${parsed.facet}`);
    }
    return Promise.all(descriptors.map(async (desc): Promise<ICatalogSettingsEntry> => {
      if (desc.settings !== undefined || desc.hasSettings !== true) return desc;
      if (refs && !wantedCanon.has(desc.id)) return desc;
      const url = this.settingsUrlOf(desc);
      if (!url) return desc;
      const schema = await this.fetchSettingsUrl(url);
      return schema !== undefined ? { ...desc, settings: schema } as ICatalogSettingsEntry : desc;
    }));
  }

  private fetchSettingsUrl(url: string): Promise<unknown> {
    let pending = this.settingsCache.get(url);
    if (!pending) {
      pending = (async () => {
        const res = await this.fetchImpl(url);
        if (!res.ok) {
          await res.body?.cancel();
          return undefined;
        }
        const full = (await res.json()) as { settings?: unknown } | null;
        return full?.settings;
      })().catch(() => {
        this.settingsCache.delete(url);
        return undefined;
      });
      this.settingsCache.set(url, pending);
    }
    return pending;
  }

  /** The drafts of the site's tile palettes, grouped by palette `pkg` across deduplicated project stores. */
  drafts(): Promise<IPaletteDrafts[]> {
    return loadGroupedDraftPools(this.hosts.slice(1), this.fetchImpl);
  }

  private settingsUrlOf(entity: IModuleDescriptor): string | undefined {
    const key = (entity as { provider?: string }).provider;
    const base = (key ? this.hosts.find((h) => h.key === key) : undefined) ?? this.hosts[0];
    const jsonKey = tileArtifactPath(entity.id, 'json');
    return base && jsonKey ? `${base.publicBase}${jsonKey}` : undefined;
  }

  /** where a file of an entity's folder is fetched — beside the entity's own artifact, at its tile host */
  private fileUrl(entity: IModuleDescriptor, file: unknown): string | undefined {
    const key = (entity as { provider?: string }).provider;
    const base = (key ? this.hosts.find((h) => h.key === key) : undefined) ?? this.hosts[0];
    if (typeof file !== 'string' || !file || !base) return undefined;
    const parsed = parseBlueprintRef(entity.id);
    if (!parsed) return `${base.publicBase}${entity.id}/${file}`;
    return parsed.facet === 'distribution'
      ? `${base.publicBase}${parsed.pkg}@${parsed.version}/${file}`
      : `${base.publicBase}${parsed.pkg}@${parsed.version}/${parsed.tile}/${file}`;
  }

  /** the public base of an entity's tile host when it is not the primary — where a page loads it from */
  private baseOf(entity: IModuleDescriptor): string | undefined {
    const key = (entity as { provider?: string }).provider;
    return key ? this.hosts.find((h) => h.key === key)?.publicBase : undefined;
  }

  /** palette entries: requested types (default: components), each paired with its editor facet */
  async entries(types?: string[], refs?: readonly string[]): Promise<ICatalogEntry[]> {
    const all = await this.descriptors(refs);
    const editors = new Set(all.filter((d) => d.reference.type === 'editor').map(facetKey));
    const wanted = new Set(types && types.length ? types : ['component']);
    return all
      .filter((d) => wanted.has(d.reference.type))
      .map((d) => {
        const iconUrl = this.fileUrl(d, (d as { icon?: unknown }).icon);
        const docUrl = this.fileUrl(d, (d as { doc?: unknown }).doc);
        const settingsUrl = d.hasSettings ? this.settingsUrlOf(d) : undefined;
        const base = this.baseOf(d);
        return {
          ...d,
          hasEditor: editors.has(facetKey(d)),
          ...(iconUrl ? { iconUrl } : {}),
          ...(docUrl ? { docUrl } : {}),
          ...(settingsUrl ? { settingsUrl } : {}),
          ...(base ? { base } : {}),
        };
      });
  }

  /** the prefabs the libraries bring — placed LIVE, by a reference that names no version */
  async libraryPrefabs(): Promise<ILibraryPrefabEntry[]> {
    return (await this.descriptors())
      .filter((d) => d.reference.type === 'prefab')
      .map((d) => ({
        namespace: d.reference.namespace,
        name: d.reference.name,
        version: d.reference.version,
        reference: prefabReference(d.reference.namespace, d.reference.name),
      }));
  }

  /** the distributions the catalog describes — what each calls itself and its pictures */
  async distributions(): Promise<IDistributionEntry[]> {
    return (await this.descriptors())
      .filter((d) => d.reference.type === 'distribution')
      .map((d) => this.toDistributionEntry(d));
  }

  private toDistributionEntry(d: IModuleDescriptor): IDistributionEntry {
    const own = d as unknown as {
      title?: unknown;
      description?: unknown;
      source?: unknown;
      icon?: unknown;
      cover?: unknown;
      internal?: unknown;
      base?: unknown;
      changes?: unknown;
      service?: { grant?: unknown };
      workbench?: Record<string, unknown>;
    };
    const grant = Array.isArray(own.service?.grant)
      ? own.service.grant.filter((g): g is string => typeof g === 'string')
      : null;
    const workbench = workbenchRolesOf(own.workbench) ?? {};
    const iconUrl = this.fileUrl(d, own.icon);
    const coverUrl = this.fileUrl(d, own.cover);
    const description = nonEmptyText(own.description);
    const source = nonEmptyText(own.source);
    const changes = nonEmptyText(own.changes);
    return {
      id: d.id,
      namespace: d.reference.namespace,
      version: d.reference.version,
      title: nonEmptyText(own.title) ?? d.reference.namespace,
      ...(description ? { description } : {}),
      ...(source ? { source } : {}),
      ...(iconUrl ? { iconUrl } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(own.internal === true ? { internal: true } : {}),
      ...(own.base === true ? { base: true } : {}),
      ...(changes ? { changes } : {}),
      ...(grant ? { service: { grant } } : {}),
      ...(Object.keys(workbench).length ? { workbench } : {}),
    };
  }

  /** the palettes that play a part in a workbench: the newest version of each, where it says so */
  async roles(): Promise<IPaletteRoles[]> {
    const newest = new Map<string, IDistributionEntry>();
    for (const d of await this.distributions()) {
      const held = newest.get(d.namespace);
      if (!held || compareVersions(d.version, held.version) > 0) newest.set(d.namespace, d);
    }
    return [...newest.values()].flatMap((d) => (d.workbench ? [{ palette: d.namespace, version: d.version, workbench: d.workbench }] : []));
  }

  async knownReferences(): Promise<Set<string>> {
    return new Set((await this.descriptors()).map((d) => d.id));
  }
}
