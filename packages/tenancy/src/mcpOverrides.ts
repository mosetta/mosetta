import { isValidPackageName } from '@mosetta/core/naming';
import type { ISqlDatabase } from './sql/database';

/** Per-project MCP exposure override at palette (`actionKey === ''`) or action (`<tile>.<action>`) granularity. */
export interface IProjectMcpOverride {
  readonly source: string;
  readonly palette: string;
  /** Empty string toggles the whole palette; `<tile>.<action>` toggles a single ServerAction. */
  readonly actionKey: string;
  readonly enabled: boolean;
  readonly updatedAt?: string;
}

export interface IProjectMcpOverrideInput {
  readonly source: string;
  readonly palette: string;
  readonly actionKey: string;
  readonly enabled: boolean;
}

export interface IProjectMcpOverridesStore {
  list(projectId: string): Promise<readonly IProjectMcpOverride[]>;
  set(projectId: string, input: IProjectMcpOverrideInput): Promise<IProjectMcpOverride | null>;
}

interface IProjectMcpOverrideRow {
  readonly source: string;
  readonly palette: string;
  readonly action_key: string;
  readonly enabled: number;
  readonly updated_at: string;
}

const ACTION_KEY_RE = /^[a-zA-Z0-9/_-]{1,128}\.[a-zA-Z][a-zA-Z0-9_]{0,127}$/;

/** Validates a stable MCP action key (`''` for palette-level override or `<tile>.<action>`). */
export function isValidMcpActionKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (value.includes('..') || value.startsWith('/') || value.includes('//')) return false;
  return ACTION_KEY_RE.test(value);
}

function overrideKey(input: Pick<IProjectMcpOverrideInput, 'source' | 'palette' | 'actionKey'>): string {
  return `${input.source}\0${input.palette}\0${input.actionKey}`;
}

function isValidInput(input: IProjectMcpOverrideInput): boolean {
  return typeof input.source === 'string' && input.source.length > 0 && input.source.length <= 128
    && isValidPackageName(input.palette)
    && isValidMcpActionKey(input.actionKey)
    && typeof input.enabled === 'boolean';
}

function mapRow(row: IProjectMcpOverrideRow): IProjectMcpOverride {
  return {
    source: row.source,
    palette: row.palette,
    actionKey: row.action_key,
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  };
}

function sortOverrides<T extends Pick<IProjectMcpOverride, 'source' | 'palette' | 'actionKey'>>(items: T[]): T[] {
  return items.sort((a, b) => a.source.localeCompare(b.source)
    || a.palette.localeCompare(b.palette)
    || a.actionKey.localeCompare(b.actionKey));
}

/** O(1) correlated subquery loading all MCP overrides inside `PROJECT_WITH_PALETTES`. */
export const MCP_OVERRIDES_SQL = `(SELECT json_group_array(json_object(
  'source', o.source, 'palette', o.palette, 'actionKey', o.action_key, 'enabled', o.enabled
)) FROM project_mcp_overrides o WHERE o.project_id = p.id) AS mcp_overrides_json`;

function parseOverrideEntry(item: unknown): IProjectMcpOverride | null {
  if (!item || typeof item !== 'object') return null;
  const { source, palette, actionKey, enabled } = item as Record<string, unknown>;
  if (typeof source !== 'string' || !source || source.length > 128) return null;
  if (typeof palette !== 'string' || !isValidPackageName(palette)) return null;
  if (!isValidMcpActionKey(actionKey)) return null;
  if (enabled !== 0 && enabled !== 1 && typeof enabled !== 'boolean') return null;
  return { source, palette, actionKey, enabled: enabled === 1 || enabled === true };
}

/** Parses project MCP overrides loaded by `MCP_OVERRIDES_SQL`. */
export function readProjectMcpOverrides(value: string | null | undefined): IProjectMcpOverride[] {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // fallback: corrupted JSON column degrades to empty overrides list
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: IProjectMcpOverride[] = [];
  for (const item of parsed) {
    const entry = parseOverrideEntry(item);
    if (entry) out.push(entry);
  }
  return sortOverrides(out);
}

/** SQL store for per-project MCP palette and action exposure overrides. */
export class SqlProjectMcpOverridesStore implements IProjectMcpOverridesStore {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => string) {}

  async list(projectId: string): Promise<IProjectMcpOverride[]> {
    const { results } = await this.db.prepare(
      `SELECT source, palette, action_key, enabled, updated_at FROM project_mcp_overrides
       WHERE project_id = ? ORDER BY source, palette, action_key`,
    ).bind(projectId).all<IProjectMcpOverrideRow>();
    return results.map(mapRow);
  }

  async set(projectId: string, input: IProjectMcpOverrideInput): Promise<IProjectMcpOverride | null> {
    if (!isValidInput(input)) return null;
    const updatedAt = this.now();
    const row = await this.db.prepare(
      `INSERT INTO project_mcp_overrides (project_id, source, palette, action_key, enabled, updated_at)
       SELECT id, ?, ?, ?, ?, ? FROM projects p WHERE p.id = ? AND p.status = 'active'
       ON CONFLICT (project_id, source, palette, action_key) DO UPDATE SET
         enabled = excluded.enabled,
         updated_at = excluded.updated_at
       RETURNING source, palette, action_key, enabled, updated_at`,
    ).bind(input.source, input.palette, input.actionKey, input.enabled ? 1 : 0, updatedAt, projectId)
      .first<IProjectMcpOverrideRow>();
    return row ? mapRow(row) : null;
  }
}

/** In-memory store for per-project MCP overrides used by `MemoryRegistry` and tests. */
export class MemoryProjectMcpOverridesStore implements IProjectMcpOverridesStore {
  private readonly projects = new Map<string, Map<string, IProjectMcpOverride>>();

  constructor(private readonly isActive: (projectId: string) => boolean, private readonly now: () => string) {}

  listSync(projectId: string): IProjectMcpOverride[] {
    return sortOverrides([...this.projects.get(projectId)?.values() ?? []]);
  }

  list(projectId: string): Promise<IProjectMcpOverride[]> {
    return Promise.resolve(this.listSync(projectId));
  }

  set(projectId: string, input: IProjectMcpOverrideInput): Promise<IProjectMcpOverride | null> {
    if (!this.isActive(projectId) || !isValidInput(input)) return Promise.resolve(null);
    const map = this.projects.get(projectId) ?? new Map<string, IProjectMcpOverride>();
    const saved: IProjectMcpOverride = { ...input, updatedAt: this.now() };
    map.set(overrideKey(input), saved);
    this.projects.set(projectId, map);
    return Promise.resolve(saved);
  }

  clearProject(projectId: string): void {
    this.projects.delete(projectId);
  }
}
