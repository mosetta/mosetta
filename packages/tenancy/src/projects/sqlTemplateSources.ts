import { IdentityError } from '@mosetta/identity';
import type { TProjectMode, TProjectStatus } from '../model';
import type { ISqlDatabase } from '../sql';
import type { IResourceCatalogueSource } from '../resources/sqlCatalogue';
import { SqlResourceOwnership } from '../resources/sqlOwnership';
import type { IResourceOwnershipRow } from '../resources/sqlOwnership';
import type { TPlatformIo } from '../identity/sqlPlatformGuard';
import type { IProjectTemplateSource, IProjectTemplateEntry } from './model';

interface ITemplateSourceRow {
  id: string; subdomain: string; namespace: string | null; status: TProjectStatus; ready: number; mode: TProjectMode;
  storage_bucket: string | null; storage_prefix: string; created_at: string; public_origin: string | null;
  disabled_distributions: string | null; attachments: string; source_key: string | null; source_generation: number; revision: number;
  ownership_rows: string;
  managed_page_names?: string | null;
}

export interface ITemplateSelectOptions {
  /** Also select live, locked, palette-managed template `pages/*` not already listed in `manifest`, excluding listed page names. */
  readonly includeManagedPages?: {
    readonly exclude?: readonly string[];
  };
}

/** Selectors come from trusted Root configuration. No R2 inventory or orphan adoption. */
export class SqlProjectTemplateSources {
  constructor(private readonly db: ISqlDatabase, private readonly io: TPlatformIo) {}

  private static discoverManagedPages(options: {
    readonly managedPageNames: readonly string[];
    readonly ownership: readonly ReturnType<typeof SqlResourceOwnership.of>[];
    readonly existing: readonly IProjectTemplateEntry[];
    readonly exclude?: readonly string[];
  }): IProjectTemplateEntry[] {
    const excluded = new Set(options.exclude ?? []);
    const seen = new Set(options.existing.filter((one) => one.kind === 'pages').map((one) => one.name));
    const ownedPages = new Set(options.ownership.filter((one) => one.kind === 'pages').map((one) => one.lookupKey));
    const discovered: IProjectTemplateEntry[] = [];
    for (const name of options.managedPageNames) {
      if (!name || excluded.has(name) || seen.has(name) || !ownedPages.has(`pages/${name}`)) continue;
      seen.add(name);
      discovered.push({ kind: 'pages', name, locked: true });
    }
    return discovered;
  }

  private static buildSource(row: ITemplateSourceRow): {
    readonly source: IResourceCatalogueSource;
    readonly ownership: ReturnType<typeof SqlResourceOwnership.of>[];
  } {
    const disabled = row.disabled_distributions === null ? [] : JSON.parse(row.disabled_distributions) as unknown;
    const attached = JSON.parse(row.attachments) as { brand: string; served: string | null; owner?: string | null }[];
    const results = JSON.parse(row.ownership_rows) as IResourceOwnershipRow[];
    if (!Array.isArray(disabled) || !disabled.every((one: unknown) => typeof one === 'string') || !Array.isArray(attached) || !Array.isArray(results)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const paletteOwners: Record<string, string> = {};
    for (const one of attached) {
      if (one.owner) paletteOwners[one.brand] = one.owner;
    }
    const source: IResourceCatalogueSource = {
      project: {
        id: row.id, subdomain: row.subdomain, namespace: row.namespace ?? row.subdomain, status: row.status, ready: row.ready === 1, mode: row.mode,
        storage: { bucket: row.storage_bucket, prefix: row.storage_prefix }, createdAt: row.created_at, publicOrigin: row.public_origin,
        disabledDistributions: disabled, palettes: attached.map((one) => one.brand), servedPalettes: attached.filter((one) => one.served !== null).map((one) => one.brand),
        ...(Object.keys(paletteOwners).length > 0 ? { paletteOwners } : {}),
      },
      sourceKey: row.source_key, sourceGeneration: row.source_generation, revision: row.revision,
    };
    if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey || results.length > 128) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return { source, ownership: results.map(SqlResourceOwnership.of) };
  }

  private static selectManifestOwnership(
    ownership: readonly ReturnType<typeof SqlResourceOwnership.of>[],
    manifest: readonly IProjectTemplateEntry[],
  ): ReturnType<typeof SqlResourceOwnership.of>[] {
    if (!manifest.length || manifest.length > 128
      || new Set(manifest.map((one) => `${one.kind}/${one.name}`)).size !== manifest.length
      || manifest.some((one) => !['pages', 'prefabs'].includes(one.kind) || !/^[a-z][A-Za-z0-9]*$/.test(one.name))) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return manifest.map((one) => {
      const matched = ownership.find((entry) => entry.kind === one.kind && entry.lookupKey === `${one.kind}/${one.name}`);
      if (!matched) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return matched;
    });
  }

  private static isSelectOptions(
    value: IProjectTemplateEntry | readonly IProjectTemplateEntry[] | ITemplateSelectOptions | undefined,
  ): value is ITemplateSelectOptions {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) && 'includeManagedPages' in value);
  }

  private static parseManagedPageNames(raw: string | null | undefined): string[] {
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((one: unknown) => typeof one === 'string')) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return parsed;
  }

  async select(
    subdomain: string,
    manifest?: readonly IProjectTemplateEntry[],
    optional?: IProjectTemplateEntry | readonly IProjectTemplateEntry[] | ITemplateSelectOptions,
  ): Promise<IProjectTemplateSource> {
    const row = await this.io(() => this.db.prepare(
      'SELECT p.*, c.source_key, c.source_generation, c.revision, '
      + '(SELECT json_group_array(json_object(\'brand\', brand, \'served\', served_by, \'owner\', owner_subdomain)) FROM '
      + '(SELECT a.brand, a.served_by, owner.subdomain AS owner_subdomain FROM palette_attachments a '
      + 'LEFT JOIN tile_palettes tp ON tp.brand = a.brand LEFT JOIN projects owner ON owner.id = tp.project_id '
      + 'WHERE a.project_id = p.id ORDER BY a.attached_at, a.brand)) AS attachments, '
      + '(SELECT json_group_array(json_object(\'project_id\', project_id, \'resource_id\', resource_id, \'kind\', kind, '
      + '\'lookup_key\', lookup_key, \'incarnation\', incarnation, \'scope_id\', scope_id, \'access_version\', access_version, '
      + '\'state\', state)) FROM '
      + '(SELECT project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state '
      + 'FROM resource_ownership WHERE project_id = p.id AND kind IN (\'pages\',\'prefabs\') '
      + 'AND state = \'live\' AND scope_id IS NOT NULL ORDER BY kind, lookup_key, resource_id)) AS ownership_rows, '
      + '(SELECT json_group_array(name) FROM '
      + '(SELECT e.name FROM project_content_entities e '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = p.id AND e.kind = \'pages\' AND e.locked = 1 AND e.deleted = 0 '
      + 'AND e.live_rev IS NOT NULL AND e.palette_origin_json IS NOT NULL '
      + 'AND r.state = \'live\' AND r.scope_id IS NOT NULL ORDER BY e.name)) AS managed_page_names '
      + 'FROM projects p JOIN project_resource_catalogues c ON c.project_id = p.id WHERE p.subdomain = ?',
    ).bind(subdomain).first<ITemplateSourceRow>());
    if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const built = SqlProjectTemplateSources.buildSource(row);
    const selectOptions = SqlProjectTemplateSources.isSelectOptions(optional) ? optional : undefined;
    // New managed slots may be absent until the template itself has been upgraded.
    const optionals: readonly IProjectTemplateEntry[] = optional && !selectOptions
      ? (Array.isArray(optional) ? optional as readonly IProjectTemplateEntry[] : [optional as IProjectTemplateEntry])
      : [];
    let resolved = manifest;
    if (resolved && optionals.length) {
      const existing = resolved;
      const additions = optionals.filter((entry) => !existing.some((one) => one.kind === entry.kind && one.name === entry.name)
        && built.ownership.some((one) => one.lookupKey === entry.kind + '/' + entry.name));
      if (additions.length) resolved = [...existing, ...additions];
    }
    if (resolved && selectOptions?.includeManagedPages) {
      const discovered = SqlProjectTemplateSources.discoverManagedPages({
        managedPageNames: SqlProjectTemplateSources.parseManagedPageNames(row.managed_page_names),
        ownership: built.ownership,
        existing: resolved,
        exclude: selectOptions.includeManagedPages.exclude,
      });
      if (discovered.length) resolved = [...resolved, ...discovered];
    }
    const ownership = resolved ? SqlProjectTemplateSources.selectManifestOwnership(built.ownership, resolved) : built.ownership;
    return { source: built.source, ownership, ...(resolved ? { manifest: structuredClone(resolved) } : {}) };
  }
}

/** JSON snapshots are Root-generated immutable data, never an HTTP authorization object. */
export const TEMPLATE_SOURCE_GUARD = `EXISTS(SELECT 1 FROM projects tp JOIN project_resource_catalogues tc ON tc.project_id=tp.id
 WHERE tp.id=json_extract(?, '$.source.project.id') AND tp.status='active' AND tp.ready=1
 AND COALESCE(tp.namespace,tp.subdomain)=json_extract(?, '$.source.project.namespace') AND tp.storage_prefix=json_extract(?, '$.source.project.storage.prefix')
 AND tp.storage_bucket IS json_extract(?, '$.source.project.storage.bucket')
 AND tc.source_key=json_extract(?, '$.source.sourceKey') AND tc.source_generation=json_extract(?, '$.source.sourceGeneration'))
 AND NOT EXISTS(SELECT 1 FROM json_each(json_extract(?, '$.ownership')) expected WHERE NOT EXISTS(
   SELECT 1 FROM resource_ownership r WHERE r.project_id=json_extract(expected.value,'$.projectId')
   AND r.resource_id=json_extract(expected.value,'$.resourceId') AND r.incarnation=json_extract(expected.value,'$.incarnation')
   AND r.kind=json_extract(expected.value,'$.kind') AND r.lookup_key=json_extract(expected.value,'$.lookupKey')
   AND r.scope_id=json_extract(expected.value,'$.scopeId') AND r.access_version=json_extract(expected.value,'$.accessVersion')
   AND r.state='live'))`;
export const templateSourceValues = (snapshot: IProjectTemplateSource): readonly unknown[]=>Array(7).fill(JSON.stringify(snapshot));
