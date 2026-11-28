import { asDisabledDistributions } from '../model';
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
}

export interface IProjectWithPaletteRow extends IProjectRow {
  palette: string | null;
  served_by?: string | null;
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

export const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.ready, EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=p.id) AS retired, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.namespace, p.disabled_distributions';

/** A project with the palettes attached to it: one row per palette (or one with none). */
export const PROJECT_WITH_PALETTES = `SELECT ${PROJECT_COLUMNS}, a.brand AS palette, a.served_by AS served_by FROM projects p LEFT JOIN palette_attachments a ON a.project_id = p.id`;

export const PALETTE_ORDER = 'ORDER BY a.attached_at, a.brand';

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
    };
  }

  static projectWithPalettes(rows: readonly IProjectWithPaletteRow[]): IProjectRecord | null {
    if (!rows.length) return null;
    const attached = rows.filter((row): row is IProjectWithPaletteRow & { palette: string } => Boolean(row.palette));
    return {
      ...SqlRegistryMappers.projectOf(rows[0]),
      palettes: attached.map((row) => row.palette),
      servedPalettes: attached.filter((row) => row.served_by).map((row) => row.palette),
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
