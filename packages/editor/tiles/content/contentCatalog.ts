// The site's tile catalog: reads public tile host descriptors (modules.json) and palette draft
// pools (drafts/pool.json) across every tile host of the site.
import {
  compareVersions,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  IModuleDescriptor,
  prefabReference,
} from '@mosetta/content';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import { mergeTileHosts } from '@mosetta/core';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { DiService, SingleDiToken } from '@mosetta/di';
import { DiInject, TILE_HOSTS_TOKEN } from '@mosetta/server-action/server';
import type { ITileHostBase } from '@mosetta/server-action/server';
import { EditorRequestError } from '../../src/errors';
import type { IPaletteDraft, IPaletteDrafts, IPaletteRoles } from './contentCommon';

export const CATALOG_TOKEN = new SingleDiToken<CatalogService>('EDITOR_CATALOG_TOKEN');

const facetKey = (d: IModuleDescriptor): string => `${d.reference.namespace}/${d.reference.name}/${d.reference.version}`;

const withSlash = (base: string): string => (base.endsWith('/') ? base : `${base}/`);

const nonEmptyText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/**
 * Loads and merges tile host descriptors, distributions, library prefabs, and palette draft pools
 * for the visual editor and content tools.
 */
@DiService(CATALOG_TOKEN)
export class CatalogService {
  /** the site's tile hosts, the primary first */
  private readonly hosts: readonly ITileHostBase[];

  private readonly fetchImpl: typeof fetch;

  private descriptorsPromise: Promise<IModuleDescriptor[]> | null = null;

  constructor(
    @DiInject(TILE_HOSTS_TOKEN)
    hosts: readonly ITileHostBase[],
  ) {
    this.hosts = hosts.map(({ key, publicBase }) => ({ key, publicBase: withSlash(publicBase) }));
    this.fetchImpl = fetch.bind(globalThis);
  }

  /**
   * Every tile the site may place, merged by the factory's own rule (a brand — one tile host, a tile
   * past the primary — with its integrity). The primary's descriptor is the editor's own: without
   * it nothing is offered. Another host that cannot be read is left out, said in the log.
   */
  descriptors(): Promise<IModuleDescriptor[]> {
    if (!this.descriptorsPromise) {
      const work = this.loadDescriptors();
      this.descriptorsPromise = work;
      work.catch(() => {
        if (this.descriptorsPromise === work) this.descriptorsPromise = null;
      });
    }
    return this.descriptorsPromise;
  }

  private async loadDescriptors(): Promise<IModuleDescriptor[]> {
    const parts = await Promise.all(this.hosts.map(async ({ key, publicBase }, index) => {
      const res = await this.fetchImpl(`${publicBase}modules.json`);
      if (res.ok) return { key, public: (await res.json()) as IModuleDescriptor[], private: [] };
      await res.body?.cancel();
      if (index === 0) throw new EditorRequestError(`catalog fetch failed: ${res.status}`, res.status);
      if (res.status !== 404) console.warn(`[mosetta editor] tile host ${key} answered ${res.status} — its tiles are not offered`);
      return { key, public: [], private: [] };
    }));
    const merged = mergeTileHosts(parts);
    for (const warning of merged.warnings) console.warn(`[mosetta editor] ${warning}`);
    return [...merged.public.entities];
  }

  /**
   * The drafts of the site's tile palettes — every tile host past the primary, as its public pool
   * says: a palette that keeps none, or cannot be read, has none.
   */
  async drafts(): Promise<IPaletteDrafts[]> {
    const read = await Promise.all(this.hosts.slice(1).map((host) => this.readHostDrafts(host)));
    return read.filter((p): p is IPaletteDrafts => p !== null);
  }

  private async readHostDrafts({ key, publicBase }: ITileHostBase): Promise<IPaletteDrafts | null> {
    try {
      // kept by nobody long: the store serves it `no-cache` (a fetch's own `cache` is no option in every runtime)
      const res = await this.fetchImpl(`${publicBase}drafts/pool.json`);
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const pool = await res.json() as { drafts?: unknown };
      const drafts = (Array.isArray(pool.drafts) ? pool.drafts as IPaletteDraft[] : [])
        .filter((d) => typeof d?.id === 'string' && d.id.length > 0 && typeof d.version === 'string' && Array.isArray(d.blocks))
        .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
      return drafts.length ? { palette: key, drafts } : null;
    } catch {
      // fallback: a palette host without a readable draft pool contributes no drafts
      return null;
    }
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
  async entries(types?: string[]): Promise<ICatalogEntry[]> {
    const all = await this.descriptors();
    const editors = new Set(all.filter((d) => d.reference.type === 'editor').map(facetKey));
    const wanted = new Set(types && types.length ? types : ['component']);
    return all
      .filter((d) => wanted.has(d.reference.type))
      .map((d) => {
        const iconUrl = this.fileUrl(d, (d as { icon?: unknown }).icon);
        const docUrl = this.fileUrl(d, (d as { doc?: unknown }).doc);
        const base = this.baseOf(d);
        return {
          ...d,
          hasEditor: editors.has(facetKey(d)),
          ...(iconUrl ? { iconUrl } : {}),
          ...(docUrl ? { docUrl } : {}),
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
