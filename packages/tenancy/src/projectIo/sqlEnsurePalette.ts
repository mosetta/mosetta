import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { paletteIdOf } from '../model';
import { PaletteEnsureConflictError } from '../errors';
import { PaletteClaimPolicy } from '../palettePolicy';
import type { ISqlDatabase } from '../sql';
import type { IProjectIoCheck, TReadProjectIo } from './model';
import { projectIoGuard } from './guardSql';

export { PaletteEnsureConflictError };

export interface IEnsuredProjectPalette {
  readonly previous: number;
  readonly next: number;
  readonly paletteId: string;
  readonly synced: boolean;
}

export interface IEnsureProjectPaletteInput {
  readonly projectId: string;
  readonly brand: string;
  readonly credentialKey: string;
  readonly paletteId?: string;
}

/** Ensures a project's tile palette exists and is attached under a live Project I/O SQL fence. */
export class SqlProjectPaletteEnsurer {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly read: TReadProjectIo,
    private readonly now: () => number = Date.now,
  ) {}

  private async precheckOwnership(input: IEnsureProjectPaletteInput): Promise<void> {
    const projectRow = await this.db.prepare('SELECT COALESCE(namespace, subdomain) AS ns FROM projects WHERE id=?')
      .bind(input.projectId).first<{ ns: string }>();
    if (!projectRow) throw new IdentityError('FORBIDDEN');
    const existingBrand = await this.db.prepare('SELECT id, project_id FROM tile_palettes WHERE brand=?')
      .bind(input.brand).first<{ id: string; project_id: string }>();
    if (existingBrand) {
      const conflict = PaletteClaimPolicy.checkExistingBrand({ projectId: existingBrand.project_id }, input.projectId, input.brand);
      if (conflict) throw PaletteClaimPolicy.toConflictError(conflict);
      return;
    }
    const brandFailure = PaletteClaimPolicy.validateNewBrand(input.brand, projectRow.ns);
    if (brandFailure) throw PaletteClaimPolicy.toConflictError(brandFailure);
    if (input.brand !== projectRow.ns) {
      const otherProject = await this.db.prepare('SELECT id FROM projects WHERE id <> ? AND COALESCE(namespace, subdomain) = ?')
        .bind(input.projectId, input.brand).first<{ id: string }>();
      const nsConflict = PaletteClaimPolicy.checkNamespaceOwner(otherProject?.id ?? null, input.projectId, input.brand);
      if (nsConflict) throw PaletteClaimPolicy.toConflictError(nsConflict);
    }
    if (!input.paletteId) return;
    const existingId = await this.db.prepare('SELECT brand FROM tile_palettes WHERE id=?')
      .bind(input.paletteId).first<{ brand: string }>();
    const idConflict = PaletteClaimPolicy.checkPaletteIdConflict(existingId?.brand ?? null, input.brand, input.paletteId);
    if (idConflict) throw PaletteClaimPolicy.toConflictError(idConflict);
  }

  private async commitEnsure(check: IProjectIoCheck, input: IEnsureProjectPaletteInput): Promise<IEnsuredProjectPalette> {
    const guard = projectIoGuard(check, input.projectId);
    const id = crypto.randomUUID();
    const desiredPaletteId = input.paletteId ?? paletteIdOf();
    const deadline = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs, check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    try {
      const result = await this.db.prepare(`${guard.cte}INSERT INTO project_io_palette_ensures(operation_id,project_id,brand,palette_id,credential_key,source_key,previous_generation,authority_json,created_at_ms)
SELECT ?,p.id,?,?,?,c.source_key,c.source_generation,?,t.now_ms ${guard.select.slice('SELECT p.id '.length)}`)
        .bind(...guard.values.slice(0, 4), id, input.brand, desiredPaletteId, input.credentialKey, JSON.stringify(check), ...guard.values.slice(4)).run();
      if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      const row = await this.db.prepare('SELECT previous_generation,next_generation FROM project_io_palette_ensures WHERE operation_id=?').bind(id)
        .first<{ previous_generation: number; next_generation: number }>();
      const paletteRow = await this.db.prepare('SELECT id FROM tile_palettes WHERE brand=? AND project_id=?').bind(input.brand, input.projectId)
        .first<{ id: string }>();
      const at = this.now();
      if (!row || !paletteRow || !Number.isSafeInteger(at) || at < check.checkedAtMs || at >= deadline) {
        throw new IdentityError('FORBIDDEN');
      }
      return {
        previous: row.previous_generation,
        next: row.next_generation,
        paletteId: paletteRow.id,
        synced: Boolean(input.paletteId && paletteRow.id !== input.paletteId),
      };
    } catch (error) {
      if (error instanceof IdentityError || error instanceof PaletteEnsureConflictError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** The active project, full original pass/family/current and actual INSERTs share one transaction. */
  async ensure(input: IEnsureProjectPaletteInput): Promise<IEnsuredProjectPalette> {
    if (!/^[a-f0-9]{64}$/.test(input.credentialKey) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.brand)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const idFailure = PaletteClaimPolicy.validatePaletteId(input.paletteId);
    if (idFailure) throw PaletteClaimPolicy.toConflictError(idFailure);
    const check = await this.read();
    ProjectCataloguePolicy.witness(check.catalogue);
    await this.precheckOwnership(input);
    return this.commitEnsure(check, input);
  }
}

/** @deprecated Use SqlProjectPaletteEnsurer.ensure(...) instead. */
export function ensureProjectPalette(
  ...args: [
    db: ISqlDatabase,
    read: TReadProjectIo,
    projectId: string,
    brand: string,
    credentialKey: string,
    now?: () => number,
    paletteId?: string,
  ]
): Promise<IEnsuredProjectPalette> {
  const [db, read, projectId, brand, credentialKey, now = Date.now, paletteId] = args;
  return new SqlProjectPaletteEnsurer(db, read, now).ensure({ projectId, brand, credentialKey, paletteId });
}
