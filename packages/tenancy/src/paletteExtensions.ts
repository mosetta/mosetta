import { isValidExtensionName } from '@mosetta/core/internal';
import type { IDisabledExtension, TExtensionKind } from '@mosetta/core/internal';
import { isValidPackageName } from '@mosetta/core/naming';
import type { ISqlDatabase } from './sql/database';

export interface IPaletteExtensionToggle {
  readonly source: string;
  readonly palette: string;
  readonly kind: TExtensionKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly updatedAt: string;
}

export interface IPaletteExtensionToggleInput {
  readonly source: string;
  readonly palette: string;
  readonly kind: TExtensionKind;
  readonly name: string;
  readonly enabled: boolean;
}

export interface IPaletteExtensionStore {
  list(projectId: string): Promise<readonly IPaletteExtensionToggle[]>;
  set(projectId: string, input: IPaletteExtensionToggleInput): Promise<IPaletteExtensionToggle | null>;
}

interface IPaletteExtensionRow {
  readonly source: string;
  readonly palette: string;
  readonly kind: string;
  readonly name: string;
  readonly enabled: number;
  readonly updated_at: string;
}

function extensionKey(input: Pick<IPaletteExtensionToggleInput, 'source' | 'palette' | 'kind' | 'name'>): string {
  return `${input.source}\0${input.palette}\0${input.kind}\0${input.name}`;
}

function isValidInput(input: IPaletteExtensionToggleInput): boolean {
  return typeof input.source === 'string' && input.source.length > 0 && input.source.length <= 128
    && isValidPackageName(input.palette)
    && (input.kind === 'slot' || input.kind === 'point')
    && isValidExtensionName(input.name)
    && typeof input.enabled === 'boolean';
}

function mapRow(row: IPaletteExtensionRow): IPaletteExtensionToggle {
  return {
    source: row.source,
    palette: row.palette,
    kind: row.kind === 'point' ? 'point' : 'slot',
    name: row.name,
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  };
}

/** O(1) correlated subquery returning only explicitly disabled palette extensions for `PROJECT_WITH_PALETTES`. */
export const DISABLED_EXTENSIONS_SQL = `(SELECT json_group_array(json_object(
  'source', ext.source, 'palette', ext.palette, 'kind', ext.kind, 'name', ext.name
)) FROM project_palette_extensions ext WHERE ext.project_id = p.id AND ext.enabled = 0) AS disabled_extensions_json`;

/** Parses disabled palette extensions loaded by `DISABLED_EXTENSIONS_SQL`. */
export function readDisabledExtensionRows(value: string | null | undefined): IDisabledExtension[] {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // fallback: corrupted JSON column degrades to empty disabled extensions list
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: IDisabledExtension[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const { source, palette, kind, name } = item as Record<string, unknown>;
    if (typeof palette !== 'string' || !isValidPackageName(palette)) continue;
    if (kind !== 'slot' && kind !== 'point') continue;
    if (!isValidExtensionName(name)) continue;
    out.push({
      ...(typeof source === 'string' && source ? { source } : {}),
      palette,
      kind,
      name,
    });
  }
  return out.sort((a, b) => (a.source ?? '').localeCompare(b.source ?? '')
    || a.palette.localeCompare(b.palette)
    || a.kind.localeCompare(b.kind)
    || a.name.localeCompare(b.name));
}

export class SqlPaletteExtensionStore implements IPaletteExtensionStore {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => string) {}

  async list(projectId: string): Promise<IPaletteExtensionToggle[]> {
    const { results } = await this.db.prepare(
      `SELECT source, palette, kind, name, enabled, updated_at FROM project_palette_extensions
       WHERE project_id = ? ORDER BY source, palette, kind, name`,
    ).bind(projectId).all<IPaletteExtensionRow>();
    return results.map(mapRow);
  }

  async set(projectId: string, input: IPaletteExtensionToggleInput): Promise<IPaletteExtensionToggle | null> {
    if (!isValidInput(input)) return null;
    const updatedAt = this.now();
    const row = await this.db.prepare(
      `INSERT INTO project_palette_extensions (project_id, source, palette, kind, name, enabled, updated_at)
       SELECT id, ?, ?, ?, ?, ?, ? FROM projects p WHERE p.id = ? AND p.status = 'active'
       ON CONFLICT (project_id, source, palette, kind, name) DO UPDATE SET
         enabled = excluded.enabled,
         updated_at = excluded.updated_at
       RETURNING source, palette, kind, name, enabled, updated_at`,
    ).bind(input.source, input.palette, input.kind, input.name, input.enabled ? 1 : 0, updatedAt, projectId)
      .first<IPaletteExtensionRow>();
    return row ? mapRow(row) : null;
  }
}

export class MemoryPaletteExtensionStore implements IPaletteExtensionStore {
  private readonly projects = new Map<string, Map<string, IPaletteExtensionToggle>>();

  constructor(private readonly isActive: (projectId: string) => boolean, private readonly now: () => string) {}

  listSync(projectId: string): IPaletteExtensionToggle[] {
    return [...this.projects.get(projectId)?.values() ?? []].sort((a, b) => (
      a.source.localeCompare(b.source) || a.palette.localeCompare(b.palette)
      || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)
    ));
  }

  disabledSync(projectId: string): IDisabledExtension[] {
    return this.listSync(projectId)
      .filter((entry) => !entry.enabled)
      .map(({ source, palette, kind, name }) => ({ source, palette, kind, name }));
  }

  list(projectId: string): Promise<IPaletteExtensionToggle[]> {
    return Promise.resolve(this.listSync(projectId));
  }

  set(projectId: string, input: IPaletteExtensionToggleInput): Promise<IPaletteExtensionToggle | null> {
    if (!this.isActive(projectId) || !isValidInput(input)) return Promise.resolve(null);
    const map = this.projects.get(projectId) ?? new Map<string, IPaletteExtensionToggle>();
    const saved: IPaletteExtensionToggle = { ...input, updatedAt: this.now() };
    map.set(extensionKey(input), saved);
    this.projects.set(projectId, map);
    return Promise.resolve(saved);
  }

  clearProject(projectId: string): void {
    this.projects.delete(projectId);
  }
}
