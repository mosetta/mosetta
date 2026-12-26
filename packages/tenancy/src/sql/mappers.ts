import { asAllowedRedirectOrigins, asDisabledDistributions, asRetiredPaletteVersions } from '../model';
import { externalCatalogPinOf } from '../externalTileHosts';
import type { IExternalTileHostRecord } from '../externalTileHosts';
import { MCP_OVERRIDES_SQL, readProjectMcpOverrides } from '../mcpOverrides';
import { PALETTE_POLICIES_SQL, readPalettePolicyRows } from '../paletteCapabilities';
import { DISABLED_EXTENSIONS_SQL, readDisabledExtensionRows } from '../paletteExtensions';
import type {
  IPaletteRecord,
  IProjectRecord,
  IRoleGrant,
  IUserRecord,
  TProjectMode,
  TProjectStatus,
} from '../model';
import type { IProjectScope } from '../scopes';

export interface IScopeRow {
  project_id: string;
  id: string;
  title: string;
  description: string;
  revision: number;
  created_at: string;
  resource_count?: number | null;
}

export interface IProjectRow {
  id: string;
  subdomain: string;
  status: string;
  ready: number;
  retired: number;
  mode: string;
  storage_bucket: string | null;
  storage_prefix: string;
  created_at: string;
  public_origin: string | null;
  namespace: string | null;
  disabled_distributions: string | null;
  retired_palette_versions?: string | null;
  allowed_redirect_origins?: string | null;
}

interface IProjectLookupRow extends IProjectRow {
  external_tile_hosts_json?: string | null;
  palette_capabilities_json?: string | null;
  disabled_extensions_json?: string | null;
  mcp_overrides_json?: string | null;
}

interface IAttachmentRow {
  palette: string | null;
  served_by?: string | null;
  owner_subdomain?: string | null;
}

export interface IProjectWithPaletteRow extends IProjectLookupRow, IAttachmentRow {}

export interface IProjectSnapshotRow extends IProjectLookupRow {
  attachments_json: string;
}

export interface IUserRow {
  id: string;
  via: string;
  login: string;
  project_limit: number | null;
  created_at: string;
}

export interface IPaletteRow {
  id: string;
  brand: string;
  project_id: string;
  created_at: string;
}

export const USER_COLUMNS = 'id, via, login, project_limit, created_at';

export const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.ready, EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=p.id) AS retired, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.namespace, p.disabled_distributions, p.retired_palette_versions, p.allowed_redirect_origins';

export const EXTERNAL_HOSTS_SQL = '(SELECT json_group_array(json_object(\'id\', e.id, \'projectId\', e.project_id, \'url\', e.url, \'label\', e.label, \'allowServerActions\', e.allow_server_actions, \'enabled\', e.enabled, \'createdAt\', e.created_at, \'pin\', json(e.pin_json))) FROM project_external_tile_hosts e WHERE e.project_id = p.id) AS external_tile_hosts_json';

export const PALETTE_ORDER = 'ORDER BY a.attached_at, a.brand';

// Sort before JSON construction so SQLite and D1 agree on both ordering and object encoding.
const ATTACHMENTS_SQL = `(SELECT json_group_array(json_object(
  'palette', brand, 'served_by', served_by, 'owner_subdomain', owner_subdomain
)) FROM (
  SELECT a.brand, a.served_by, owner.subdomain AS owner_subdomain
  FROM palette_attachments a
  LEFT JOIN tile_palettes tp ON tp.brand = a.brand
  LEFT JOIN projects owner ON owner.id = tp.project_id
  WHERE a.project_id = p.id ${PALETTE_ORDER}
)) AS attachments_json`;

/** One snapshot per project. Compute and transfer the project policies once regardless of palette count. */
export const PROJECT_WITH_PALETTES = `SELECT ${PROJECT_COLUMNS}, ${ATTACHMENTS_SQL}, ${EXTERNAL_HOSTS_SQL}, ${PALETTE_POLICIES_SQL}, ${DISABLED_EXTENSIONS_SQL}, ${MCP_OVERRIDES_SQL} FROM projects p`;

export const PROJECT_LOOKUPS = Object.freeze({
  subdomain: PROJECT_WITH_PALETTES + ' WHERE p.subdomain = ?',
  id: PROJECT_WITH_PALETTES + ' WHERE p.id = ?',
  namespace: PROJECT_WITH_PALETTES + ' WHERE COALESCE(p.namespace, p.subdomain) = ?',
});

/** Pure row-to-domain mappers for `SqlRegistry`. */
export class SqlRegistryMappers {
  static scopeOf(row: IScopeRow): IProjectScope {
    return {
      projectId: row.project_id,
      id: row.id,
      title: row.title,
      description: row.description,
      revision: row.revision,
      createdAt: row.created_at,
      ...(row.resource_count !== undefined && row.resource_count !== null ? { resourceCount: Number(row.resource_count) } : {}),
    };
  }

  /** Parses the stored JSON list of disabled distribution namespaces; unreadable data falls back to empty. */
  static disabledOf(text: string | null): string[] {
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed) ? asDisabledDistributions(parsed) ?? [] : [];
    } catch {
      // fallback: corrupted disabled_distributions JSON is treated as no disabled distributions
      return [];
    }
  }

  /** Parses the stored JSON list of emergency-retired `pkg@ver` entries; unreadable data falls back to empty. */
  static retiredPaletteVersionsOf(text: string | null | undefined): string[] {
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed) ? asRetiredPaletteVersions(parsed) ?? [] : [];
    } catch {
      // fallback: corrupted retired_palette_versions JSON is treated as no retired versions
      return [];
    }
  }

  /** Parses the stored JSON list of allowed redirect origins; unreadable data falls back to empty. */
  static allowedRedirectOriginsOf(text: string | null | undefined): string[] {
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed) ? asAllowedRedirectOrigins(parsed) ?? [] : [];
    } catch {
      // fallback: corrupted allowed_redirect_origins JSON is treated as empty allowlist (fail-closed)
      return [];
    }
  }

  static projectOf(row: IProjectRow): IProjectRecord {
    return {
      id: row.id,
      namespace: row.namespace ?? row.subdomain,
      subdomain: row.subdomain,
      status: row.status as TProjectStatus,
      ready: row.ready === 1,
      retired: row.retired === 1,
      mode: row.mode as TProjectMode,
      storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
      createdAt: row.created_at,
      publicOrigin: row.public_origin ?? null,
      disabledDistributions: SqlRegistryMappers.disabledOf(row.disabled_distributions),
      retiredPaletteVersions: SqlRegistryMappers.retiredPaletteVersionsOf(row.retired_palette_versions),
      allowedRedirectOrigins: SqlRegistryMappers.allowedRedirectOriginsOf(row.allowed_redirect_origins),
    };
  }

  static externalTileHostsOf(text: string | null | undefined): IExternalTileHostRecord[] {
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) return [];
      const hosts: IExternalTileHostRecord[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        if (typeof r.id !== 'string' || typeof r.projectId !== 'string' || typeof r.url !== 'string') continue;
        const pin = externalCatalogPinOf(r.pin);
        hosts.push({
          ...(pin ? { pin } : {}),
          id: r.id,
          projectId: r.projectId,
          url: r.url,
          label: typeof r.label === 'string' ? r.label : null,
          allowServerActions: r.allowServerActions === 1 || r.allowServerActions === true,
          enabled: r.enabled === 1 || r.enabled === true,
          createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
        });
      }
      return hosts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    } catch {
      // fallback: unreadable JSON falls back to empty external tile hosts list
      return [];
    }
  }

  static projectWithPalettes(rows: readonly (IProjectWithPaletteRow | IProjectSnapshotRow)[]): IProjectRecord | null {
    if (!rows.length) return null;
    // Existing adapters can also supply the original joined rows, one per attachment.
    const entries: readonly IAttachmentRow[] = 'attachments_json' in rows[0]
      ? JSON.parse(rows[0].attachments_json) as IAttachmentRow[]
      : rows.filter(row => 'palette' in row);
    const attached = entries.filter((row): row is IAttachmentRow & { palette: string } => Boolean(row.palette));
    const externalTileHosts = SqlRegistryMappers.externalTileHostsOf(rows[0].external_tile_hosts_json);
    const paletteCapabilities = readPalettePolicyRows(rows[0].palette_capabilities_json);
    const disabledExtensions = readDisabledExtensionRows(rows[0].disabled_extensions_json);
    const mcpOverrides = readProjectMcpOverrides(rows[0].mcp_overrides_json);
    const paletteOwners: Record<string, string> = {};
    for (const row of attached) {
      if (row.owner_subdomain) paletteOwners[row.palette] = row.owner_subdomain;
    }
    return {
      ...SqlRegistryMappers.projectOf(rows[0]),
      palettes: attached.map((row) => row.palette),
      servedPalettes: attached.filter((row) => row.served_by).map((row) => row.palette),
      ...(Object.keys(paletteOwners).length > 0 ? { paletteOwners } : {}),
      ...(externalTileHosts.length > 0 ? { externalTileHosts } : {}),
      ...(paletteCapabilities.length > 0 ? { paletteCapabilities } : {}),
      ...(disabledExtensions.length > 0 ? { disabledExtensions } : {}),
      ...(mcpOverrides.length > 0 ? { mcpOverrides } : {}),
    };
  }

  static grantOf(row: { role_id: string }): IRoleGrant {
    return { roleId: row.role_id };
  }

  static paletteOf(row: IPaletteRow): IPaletteRecord {
    return { id: row.id, brand: row.brand, projectId: row.project_id, createdAt: row.created_at };
  }

  static userOf(row: IUserRow): IUserRecord {
    return {
      id: row.id,
      via: row.via,
      login: row.login,
      projectLimit: row.project_limit === null ? null : Number(row.project_limit),
      createdAt: row.created_at,
    };
  }
}
