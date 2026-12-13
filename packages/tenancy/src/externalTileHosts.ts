import { SqlHelpers } from './sql/database';
import type { ISqlDatabase, ISqlStatement } from './sql/database';

export interface IExternalCatalogVersion {
  readonly version: string;
  readonly integrity: string;
}

export interface IExternalCatalogPin extends IExternalCatalogVersion {
  readonly palette: string;
  readonly previous?: readonly IExternalCatalogVersion[];
}

function externalVersionOf(raw: unknown): IExternalCatalogVersion | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const pin = raw as Partial<IExternalCatalogVersion>;
  if (typeof pin.version !== 'string' || typeof pin.integrity !== 'string'
    || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(pin.integrity)) return undefined;
  return { version: pin.version, integrity: pin.integrity };
}

export function externalCatalogPinOf(raw: unknown): IExternalCatalogPin | undefined {
  const active = externalVersionOf(raw);
  const fields = raw as Partial<IExternalCatalogPin>;
  if (!active || typeof fields.palette !== 'string') return undefined;
  const previous = Array.isArray(fields.previous) ? fields.previous.map(externalVersionOf).filter((entry) => entry !== undefined) : [];
  return { palette: fields.palette, ...active, ...(previous.length > 0 ? { previous } : {}) };
}

function parsePin(raw: string | null): IExternalCatalogPin | undefined {
  try {
    return raw ? externalCatalogPinOf(JSON.parse(raw)) : undefined;
  } catch {
    // fallback: a malformed saved pin cannot enable the release
    return undefined;
  }
}

/** A pinned external HTTPS catalog release attached to a project. */
export interface IExternalTileHostRecord {
  readonly id: string;
  readonly projectId: string;
  /** Canonical base URL ending with `/`. */
  readonly url: string;
  readonly label: string | null;
  /** False by default (client-only); true allows the host factory to run its server sides in an isolate. */
  readonly allowServerActions: boolean;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly pin?: IExternalCatalogPin;
}

export interface IAddExternalTileHostInput {
  readonly url: string;
  readonly label?: string | null;
  readonly allowServerActions?: boolean;
  readonly pin?: IExternalCatalogPin;
}

export interface IUpdateExternalTileHostPatch {
  readonly label?: string | null;
  readonly allowServerActions?: boolean;
  readonly enabled?: boolean;
  readonly upgrade?: { readonly expectedIntegrity: string; readonly pin: IExternalCatalogPin };
}

export type TAddExternalTileHostResult
  = | { readonly ok: true; readonly host: IExternalTileHostRecord }
    | { readonly ok: false; readonly code: 'NOT_FOUND' | 'DUPLICATE_URL'; readonly message: string };

export interface IExternalTileHostsStore {
  list(projectId: string): Promise<IExternalTileHostRecord[]>;
  add(projectId: string, input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult>;
  update(projectId: string, id: string, patch: IUpdateExternalTileHostPatch): Promise<IExternalTileHostRecord | null>;
  remove(projectId: string, id: string): Promise<boolean>;
}

interface IExternalTileHostRow {
  readonly id: string;
  readonly project_id: string;
  readonly url: string;
  readonly label: string | null;
  readonly allow_server_actions: number;
  readonly enabled: number;
  readonly created_at: string;
  readonly pin_json: string | null;
}

function mapRow(row: IExternalTileHostRow): IExternalTileHostRecord {
  const pin = parsePin(row.pin_json);
  return {
    id: row.id,
    projectId: row.project_id,
    url: row.url,
    label: row.label,
    allowServerActions: row.allow_server_actions === 1,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    ...(pin ? { pin } : {}),
  };
}

function normalizeLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

export function newExternalTileHost(
  ...[projectId, input, createdAt, freshId]: [string, IAddExternalTileHostInput, string, string]
): IExternalTileHostRecord {
  const id = `ext_${freshId.replace(/-/g, '').slice(0, 16)}`;
  return {
    id, projectId, url: input.url, label: normalizeLabel(input.label), allowServerActions: input.allowServerActions === true,
    enabled: true, createdAt, ...(input.pin ? { pin: input.pin } : {}),
  };
}

export function prepareExternalTileHostAdd(database: ISqlDatabase, record: IExternalTileHostRecord): ISqlStatement {
  const { id, url, label, allowServerActions, createdAt, pin, projectId } = record;
  return database.prepare(`INSERT INTO project_external_tile_hosts (id, project_id, url, label, allow_server_actions, enabled, created_at, pin_json)
    SELECT ?, id, ?, ?, ?, 1, ?, ? FROM projects WHERE id = ?`)
    .bind(id, url, label, Number(allowServerActions), createdAt, pin ? JSON.stringify(pin) : null, projectId);
}

export function prepareExternalTileHostUpgrade(
  ...[database, projectId, id, upgrade]: [ISqlDatabase, string, string, NonNullable<IUpdateExternalTileHostPatch['upgrade']>]
): ISqlStatement {
  return database.prepare(`UPDATE project_external_tile_hosts SET pin_json = ?, allow_server_actions = 0
    WHERE project_id = ? AND id = ? AND enabled = 1 AND json_extract(pin_json, '$.integrity') = ?
    RETURNING id, project_id, url, label, allow_server_actions, enabled, created_at, pin_json`)
    .bind(JSON.stringify(upgrade.pin), projectId, id, upgrade.expectedIntegrity);
}

/** SQLite / D1 store for external project tile hosts. */
export class SqlExternalTileHostsStore implements IExternalTileHostsStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly now: () => string,
    private readonly newId: () => string,
  ) {}

  async list(projectId: string): Promise<IExternalTileHostRecord[]> {
    const { results } = await this.db
      .prepare(
        'SELECT id, project_id, url, label, allow_server_actions, enabled, created_at, pin_json '
        + 'FROM project_external_tile_hosts WHERE project_id = ? ORDER BY created_at, id',
      )
      .bind(projectId)
      .all<IExternalTileHostRow>();
    return results.map(mapRow);
  }

  async add(projectId: string, input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult> {
    const host = newExternalTileHost(projectId, input, this.now(), this.newId());
    try {
      const result = await prepareExternalTileHostAdd(this.db, host).run();
      if (SqlHelpers.changed(result) === 0) {
        return { ok: false, code: 'NOT_FOUND', message: 'Project not found' };
      }
      return {
        ok: true,
        host,
      };
    } catch (error) {
      if (SqlHelpers.isUniqueViolation(error)) {
        return { ok: false, code: 'DUPLICATE_URL', message: `Tile host ${input.url} is already attached` };
      }
      throw error;
    }
  }

  async update(
    projectId: string,
    id: string,
    patch: IUpdateExternalTileHostPatch,
  ): Promise<IExternalTileHostRecord | null> {
    if (patch.upgrade) {
      const upgraded = await prepareExternalTileHostUpgrade(this.db, projectId, id, patch.upgrade).first<IExternalTileHostRow>();
      return upgraded ? mapRow(upgraded) : null;
    }
    const updated = await this.db.prepare(
      'UPDATE project_external_tile_hosts SET label = CASE WHEN ? THEN ? ELSE label END, '
      + 'allow_server_actions = COALESCE(?, allow_server_actions), enabled = COALESCE(?, enabled) '
      + 'WHERE project_id = ? AND id = ? RETURNING id, project_id, url, label, allow_server_actions, enabled, created_at, pin_json',
    ).bind(
      patch.label !== undefined ? 1 : 0, normalizeLabel(patch.label),
      patch.allowServerActions === undefined ? null : Number(patch.allowServerActions),
      patch.enabled === undefined ? null : Number(patch.enabled), projectId, id,
    ).first<IExternalTileHostRow>();
    return updated ? mapRow(updated) : null;
  }

  async remove(projectId: string, id: string): Promise<boolean> {
    const res = await this.db
      .prepare('DELETE FROM project_external_tile_hosts WHERE project_id = ? AND id = ?')
      .bind(projectId, id)
      .run();
    return SqlHelpers.changed(res) > 0;
  }
}

/** In-memory store for external project tile hosts (used by `MemoryRegistry`). */
export class MemoryExternalTileHostsStore implements IExternalTileHostsStore {
  private readonly byProject = new Map<string, IExternalTileHostRecord[]>();

  constructor(
    private readonly hasProject: (id: string) => boolean,
    private readonly now: () => string,
    private readonly newId: () => string,
  ) {}

  listSync(projectId: string): IExternalTileHostRecord[] {
    return (this.byProject.get(projectId) ?? []).map((h) => ({ ...h }));
  }

  list(projectId: string): Promise<IExternalTileHostRecord[]> {
    return Promise.resolve(this.listSync(projectId));
  }

  add(projectId: string, input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult> {
    if (!this.hasProject(projectId)) {
      return Promise.resolve({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }
    const existing = this.byProject.get(projectId) ?? [];
    if (existing.some((h) => input.pin ? h.pin?.palette === input.pin.palette : !h.pin && h.url === input.url)) {
      return Promise.resolve({ ok: false, code: 'DUPLICATE_URL', message: `Tile host ${input.url} is already attached` });
    }
    const host = newExternalTileHost(projectId, input, this.now(), this.newId());
    this.byProject.set(projectId, [...existing, host]);
    return Promise.resolve({ ok: true, host: { ...host } });
  }

  update(
    projectId: string,
    id: string,
    patch: IUpdateExternalTileHostPatch,
  ): Promise<IExternalTileHostRecord | null> {
    const existing = this.byProject.get(projectId) ?? [];
    const idx = existing.findIndex((h) => h.id === id);
    if (idx === -1) return Promise.resolve(null);
    const current = existing[idx];
    const upgrade = patch.upgrade;
    if (upgrade && (!current.enabled || current.pin?.integrity !== upgrade.expectedIntegrity)) return Promise.resolve(null);
    const updated: IExternalTileHostRecord = {
      ...current,
      label: patch.label !== undefined ? normalizeLabel(patch.label) : current.label,
      allowServerActions: patch.allowServerActions !== undefined ? patch.allowServerActions : current.allowServerActions,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      ...(upgrade ? { pin: upgrade.pin, allowServerActions: false } : {}),
    };
    const next = [...existing];
    next[idx] = updated;
    this.byProject.set(projectId, next);
    return Promise.resolve({ ...updated });
  }

  remove(projectId: string, id: string): Promise<boolean> {
    const existing = this.byProject.get(projectId) ?? [];
    const next = existing.filter((h) => h.id !== id);
    if (next.length === existing.length) return Promise.resolve(false);
    this.byProject.set(projectId, next);
    return Promise.resolve(true);
  }

  clearProject(projectId: string): void {
    this.byProject.delete(projectId);
  }
}
