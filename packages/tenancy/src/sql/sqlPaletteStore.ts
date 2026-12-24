import { Errors } from '@mosetta/core';
import { paletteIdOf } from '../model';
import type { IPaletteRecord, IProjectRecord } from '../model';
import type { TEnsurePaletteResult } from '../registry';
import { TenancyStorageError } from '../errors';
import { PaletteClaimPolicy } from '../palettePolicy';
import type { TPaletteClaimFailure } from '../palettePolicy';
import { SqlHelpers } from './database';
import type { ISqlDatabase, ISqlStatement } from './database';
import { SqlRegistryMappers } from './mappers';
import type { IPaletteRow } from './mappers';

export interface ISqlPaletteAttachmentInput {
  readonly projectId: string;
  readonly brand: string;
  readonly ownerSubdomain: string;
  readonly attachedAt: string;
}

/** Prepares an atomic `palette_attachments` insert for a same-instance palette owned by another active project. */
export function preparePaletteAttachmentAdd(db: ISqlDatabase, input: ISqlPaletteAttachmentInput): ISqlStatement {
  return db.prepare(
    'INSERT INTO palette_attachments (project_id, brand, attached_at) '
    + 'SELECT p.id, t.brand, ? FROM projects p '
    + 'JOIN tile_palettes t ON t.brand = ? '
    + 'JOIN projects owner ON owner.id = t.project_id '
    + 'WHERE p.id = ? AND t.project_id <> p.id AND owner.subdomain = ? AND owner.status = \'active\' '
    + 'ON CONFLICT (project_id, brand) DO NOTHING',
  ).bind(input.attachedAt, input.brand, input.projectId, input.ownerSubdomain);
}

export interface ISqlPaletteStorePorts {
  readonly db: ISqlDatabase;
  readonly now: () => string;
  readonly newId: () => string;
  readonly byId: (id: string) => Promise<IProjectRecord | null>;
  readonly byNamespace: (namespace: string) => Promise<IProjectRecord | null>;
}

/** Palette ownership, GUID uniqueness, and served-palette attachment operations over SQL. */
export class SqlPaletteStore {
  constructor(private readonly ports: ISqlPaletteStorePorts) {}

  async palette(brand: string): Promise<IPaletteRecord | null> {
    const row = await this.ports.db.prepare('SELECT id, brand, project_id, created_at FROM tile_palettes WHERE brand = ?')
      .bind(brand).first<IPaletteRow>();
    return row ? SqlRegistryMappers.paletteOf(row) : null;
  }

  async paletteById(id: string): Promise<IPaletteRecord | null> {
    const row = await this.ports.db.prepare('SELECT id, brand, project_id, created_at FROM tile_palettes WHERE id = ?')
      .bind(id).first<IPaletteRow>();
    return row ? SqlRegistryMappers.paletteOf(row) : null;
  }

  private async validateNewClaim(
    ...args: [project: IProjectRecord, brand: string, paletteId: string | undefined, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TPaletteClaimFailure | null> {
    const [project, brand, paletteId, options] = args;
    const brandFailure = PaletteClaimPolicy.validateNewBrand(brand, project.namespace, options);
    if (brandFailure) return brandFailure;
    if (brand !== project.namespace) {
      const ownerOfNs = await this.ports.byNamespace(brand);
      const nsFailure = PaletteClaimPolicy.checkNamespaceOwner(ownerOfNs?.id ?? null, project.id, brand);
      if (nsFailure) return nsFailure;
    }
    if (!paletteId) return null;
    const byId = await this.paletteById(paletteId);
    return PaletteClaimPolicy.checkPaletteIdConflict(byId?.brand ?? null, brand, paletteId);
  }

  private async persistPalette(projectId: string, brand: string, paletteId: string | undefined): Promise<TPaletteClaimFailure | null> {
    const at = this.ports.now();
    const id = paletteId ?? paletteIdOf(this.ports.newId());
    try {
      await this.ports.db.batch([
        this.ports.db.prepare(
          'INSERT INTO tile_palettes (id, brand, project_id, created_at) SELECT ?, ?, id, ? FROM projects WHERE id = ? '
          + 'ON CONFLICT (brand) DO NOTHING',
        ).bind(id, brand, at, projectId),
        this.ports.db.prepare(
          'INSERT INTO palette_attachments (project_id, brand, attached_at) SELECT p.id, t.brand, ? FROM projects p '
          + 'JOIN tile_palettes t ON t.project_id = p.id AND t.brand = ? WHERE p.id = ? '
          + 'ON CONFLICT (project_id, brand) DO NOTHING',
        ).bind(at, brand, projectId),
      ]);
      return null;
    } catch (error) {
      if (paletteId) {
        const byId = await this.paletteById(paletteId);
        const conflict = PaletteClaimPolicy.checkPaletteIdConflict(byId?.brand ?? null, brand, paletteId);
        if (conflict) return conflict;
      }
      throw new TenancyStorageError(`ensuring palette "${brand}" failed`, {
        parentError: Errors.toError(error),
        details: { projectId, brand },
      });
    }
  }

  async ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TEnsurePaletteResult> {
    const [projectId, brand, paletteId, options] = args;
    const idFailure = PaletteClaimPolicy.validatePaletteId(paletteId);
    if (idFailure) return idFailure;
    const project = await this.ports.byId(projectId);
    if (!project) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` };
    const existing = await this.palette(brand);
    if (existing) {
      const conflict = PaletteClaimPolicy.checkExistingBrand(existing, projectId, brand);
      if (conflict) return conflict;
      await this.ports.db.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?) ON CONFLICT (project_id, brand) DO NOTHING')
        .bind(projectId, brand, this.ports.now()).run();
      return { ok: true, palette: existing, synced: Boolean(paletteId && existing.id !== paletteId) };
    }
    const precheck = await this.validateNewClaim(project, brand, paletteId, options);
    if (precheck) return precheck;
    const writeFailure = await this.persistPalette(projectId, brand, paletteId);
    if (writeFailure) return writeFailure;
    const row = await this.palette(brand);
    if (!row) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` };
    const ownerConflict = PaletteClaimPolicy.checkExistingBrand(row, projectId, brand);
    if (ownerConflict) return ownerConflict;
    return { ok: true, palette: row, synced: Boolean(paletteId && row.id !== paletteId) };
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const project = await this.ports.byId(projectId);
    if (!project) return null;
    const ensured = await this.ensurePalette(projectId, project.namespace);
    return ensured.ok ? ensured.palette : null;
  }

  async attachPalette(projectId: string, brand: string, ownerSubdomain: string): Promise<boolean> {
    const done = await preparePaletteAttachmentAdd(this.ports.db, {
      projectId,
      brand,
      ownerSubdomain,
      attachedAt: this.ports.now(),
    }).run();
    return SqlHelpers.changed(done) > 0;
  }

  async attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    // Taken as a service where it was taken as code: the same attachment, served now.
    const done = await this.ports.db.prepare(
      'INSERT INTO palette_attachments (project_id, brand, attached_at, served_by) SELECT p.id, t.brand, ?, ? FROM projects p '
      + 'JOIN tile_palettes t ON t.brand = ? WHERE p.id = ? AND t.project_id <> p.id '
      + 'ON CONFLICT (project_id, brand) DO UPDATE SET served_by = excluded.served_by',
    ).bind(this.ports.now(), servedBy, brand, projectId).run();
    return SqlHelpers.changed(done) > 0;
  }

  async detachServed(projectId: string, brand: string): Promise<void> {
    await this.ports.db.prepare('DELETE FROM palette_attachments WHERE project_id = ? AND brand = ? AND served_by IS NOT NULL')
      .bind(projectId, brand).run();
  }
}
