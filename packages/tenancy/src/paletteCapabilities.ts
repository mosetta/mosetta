import { ACTION_CAPABILITIES } from '@mosetta/server-action/core';
import type { TActionCapability } from '@mosetta/server-action/core';
import type { ISqlDatabase } from './sql/database';

export interface IPaletteCapabilitySelection {
  readonly source: string;
  readonly palette: string;
  readonly version: string;
  readonly required: readonly TActionCapability[];
  readonly granted: readonly TActionCapability[];
}

export interface IPaletteCapabilityPolicy extends IPaletteCapabilitySelection {
  readonly revision: number;
}

export interface IPaletteCapabilityStore {
  list(projectId: string): Promise<readonly IPaletteCapabilityPolicy[]>;
  /** Revision zero creates the first decision. A stale revision cannot replace current grants. */
  put(projectId: string, selection: IPaletteCapabilitySelection, expectedRevision: number): Promise<IPaletteCapabilityPolicy | null>;
}

export function paletteCapabilityKey(source: string, palette: string): string {
  return `${source}\0${palette}`;
}

export function paletteCapabilitiesOf(value: unknown): TActionCapability[] {
  return Array.isArray(value) ? ACTION_CAPABILITIES.filter((capability) => value.includes(capability)) : [];
}

interface IPalettePolicyRow {
  readonly source: string;
  readonly palette: string;
  readonly version: string;
  readonly revision: number;
  readonly required_json: string;
  readonly granted_json: string;
}

const COLUMNS = 'source, palette, version, revision, required_json, granted_json';

function legacyNormalizedCapabilities(value: unknown): TActionCapability[] {
  if (!Array.isArray(value)) return [];
  const mapped: unknown[] = (value as readonly unknown[]).map((item) => (item === 'host.outbound' ? 'actions.invoke' : item));
  return paletteCapabilitiesOf(mapped);
}

function mapRow(row: IPalettePolicyRow): IPaletteCapabilityPolicy {
  return {
    source: row.source,
    palette: row.palette,
    version: row.version,
    revision: row.revision,
    required: legacyNormalizedCapabilities(JSON.parse(row.required_json)),
    granted: legacyNormalizedCapabilities(JSON.parse(row.granted_json)),
  };
}

/** Use the same policy rows for the route's project snapshot and the editor's direct store. */
export const PALETTE_POLICIES_SQL = `(SELECT json_group_array(json_object(
  'source', policy.source, 'palette', policy.palette, 'version', policy.version, 'revision', policy.revision,
  'required_json', policy.required_json, 'granted_json', policy.granted_json
)) FROM project_palette_capabilities policy WHERE policy.project_id = p.id) AS palette_capabilities_json`;

export function readPalettePolicyRows(value: string | null | undefined): IPaletteCapabilityPolicy[] {
  return value ? (JSON.parse(value) as IPalettePolicyRow[]).map(mapRow) : [];
}

export class SqlPaletteCapabilityStore implements IPaletteCapabilityStore {
  constructor(private readonly db: ISqlDatabase) {}

  async list(projectId: string): Promise<IPaletteCapabilityPolicy[]> {
    const { results } = await this.db.prepare(`SELECT ${COLUMNS} FROM project_palette_capabilities
      WHERE project_id = ? ORDER BY source, palette`).bind(projectId).all<IPalettePolicyRow>();
    return results.map(mapRow);
  }

  async put(...args: Parameters<IPaletteCapabilityStore['put']>): Promise<IPaletteCapabilityPolicy | null> {
    const [projectId, { source, palette, version, required, granted }, revision] = args;
    if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) return null;
    const row = await this.db.prepare(`INSERT INTO project_palette_capabilities
      (project_id, source, palette, version, revision, required_json, granted_json)
      SELECT id, ?, ?, ?, ?, ?, ? FROM projects p WHERE p.id = ? AND p.status = 'active'
      AND (? = 0 OR EXISTS (SELECT 1 FROM project_palette_capabilities
        WHERE project_id = p.id AND source = ? AND palette = ? AND revision = ?))
      ON CONFLICT (project_id, source, palette) DO UPDATE SET
        version = excluded.version, revision = excluded.revision,
        required_json = excluded.required_json, granted_json = excluded.granted_json
      WHERE project_palette_capabilities.revision = ?
      RETURNING ${COLUMNS}`)
      .bind(source, palette, version, revision + 1, JSON.stringify(paletteCapabilitiesOf(required)),
        JSON.stringify(paletteCapabilitiesOf(granted)), projectId, revision, source, palette, revision, revision)
      .first<IPalettePolicyRow>();
    return row ? mapRow(row) : null;
  }
}

export class MemoryPaletteCapabilityStore implements IPaletteCapabilityStore {
  private readonly projects = new Map<string, Map<string, IPaletteCapabilityPolicy>>();

  constructor(private readonly isActive: (projectId: string) => boolean) {}

  listSync(projectId: string): IPaletteCapabilityPolicy[] {
    return [...this.projects.get(projectId)?.values() ?? []].sort((a, b) => (
      a.source.localeCompare(b.source) || a.palette.localeCompare(b.palette)
    ));
  }

  list(projectId: string): Promise<IPaletteCapabilityPolicy[]> {
    return Promise.resolve(this.listSync(projectId));
  }

  put(...args: Parameters<IPaletteCapabilityStore['put']>): Promise<IPaletteCapabilityPolicy | null> {
    const [projectId, selection, revision] = args;
    if (!this.isActive(projectId) || !Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) return Promise.resolve(null);
    const policies = this.projects.get(projectId) ?? new Map<string, IPaletteCapabilityPolicy>();
    const key = paletteCapabilityKey(selection.source, selection.palette);
    if ((policies.get(key)?.revision ?? 0) !== revision) return Promise.resolve(null);
    const policy = {
      ...selection,
      revision: revision + 1,
      required: paletteCapabilitiesOf(selection.required),
      granted: paletteCapabilitiesOf(selection.granted),
    };
    policies.set(key, policy);
    this.projects.set(projectId, policies);
    return Promise.resolve(policy);
  }

  clearProject(projectId: string): void {
    this.projects.delete(projectId);
  }
}
