import { SqlHelpers } from './sql/database';
import type { ISqlDatabase } from './sql/database';

/** An external public HTTPS tile host attached to a project (`modules.json` over `transport: 'web'`). */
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
}

export interface IAddExternalTileHostInput {
  readonly url: string;
  readonly label?: string | null;
  readonly allowServerActions?: boolean;
}

export interface IUpdateExternalTileHostPatch {
  readonly label?: string | null;
  readonly allowServerActions?: boolean;
  readonly enabled?: boolean;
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
}

function mapRow(row: IExternalTileHostRow): IExternalTileHostRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    url: row.url,
    label: row.label,
    allowServerActions: row.allow_server_actions === 1,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  };
}

function normalizeLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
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
        'SELECT id, project_id, url, label, allow_server_actions, enabled, created_at '
        + 'FROM project_external_tile_hosts WHERE project_id = ? ORDER BY created_at, id',
      )
      .bind(projectId)
      .all<IExternalTileHostRow>();
    return results.map(mapRow);
  }

  async add(projectId: string, input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult> {
    const id = `ext_${this.newId().replace(/-/g, '').slice(0, 16)}`;
    const createdAt = this.now();
    const label = normalizeLabel(input.label);
    const allowServerActions = input.allowServerActions === true;
    try {
      const result = await this.db
        .prepare(
          'INSERT INTO project_external_tile_hosts (id, project_id, url, label, allow_server_actions, enabled, created_at) '
          + 'SELECT ?, id, ?, ?, ?, 1, ? FROM projects WHERE id = ?',
        )
        .bind(id, input.url, label, allowServerActions ? 1 : 0, createdAt, projectId)
        .run();
      if (SqlHelpers.changed(result) === 0) {
        return { ok: false, code: 'NOT_FOUND', message: 'Project not found' };
      }
      return {
        ok: true,
        host: { id, projectId, url: input.url, label, allowServerActions, enabled: true, createdAt },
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
    const existing = await this.db
      .prepare(
        'SELECT id, project_id, url, label, allow_server_actions, enabled, created_at '
        + 'FROM project_external_tile_hosts WHERE project_id = ? AND id = ?',
      )
      .bind(projectId, id)
      .first<IExternalTileHostRow>();
    if (!existing) return null;
    const nextLabel = patch.label !== undefined ? normalizeLabel(patch.label) : existing.label;
    const nextAllow = patch.allowServerActions !== undefined ? (patch.allowServerActions ? 1 : 0) : existing.allow_server_actions;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
    await this.db
      .prepare('UPDATE project_external_tile_hosts SET label = ?, allow_server_actions = ?, enabled = ? WHERE project_id = ? AND id = ?')
      .bind(nextLabel, nextAllow, nextEnabled, projectId, id)
      .run();
    return {
      ...mapRow(existing),
      label: nextLabel,
      allowServerActions: nextAllow === 1,
      enabled: nextEnabled === 1,
    };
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
    if (existing.some((h) => h.url === input.url)) {
      return Promise.resolve({ ok: false, code: 'DUPLICATE_URL', message: `Tile host ${input.url} is already attached` });
    }
    const host: IExternalTileHostRecord = {
      id: `ext_${this.newId().replace(/-/g, '').slice(0, 16)}`,
      projectId,
      url: input.url,
      label: normalizeLabel(input.label),
      allowServerActions: input.allowServerActions === true,
      enabled: true,
      createdAt: this.now(),
    };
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
    const updated: IExternalTileHostRecord = {
      ...current,
      label: patch.label !== undefined ? normalizeLabel(patch.label) : current.label,
      allowServerActions: patch.allowServerActions !== undefined ? patch.allowServerActions : current.allowServerActions,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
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
