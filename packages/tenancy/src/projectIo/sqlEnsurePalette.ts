import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { PALETTE_ID_RE, paletteBrandIssue, paletteIdOf } from '../model';
import type { ISqlDatabase } from '../sql';
import type { TReadProjectIo } from './model';
import { projectIoGuard } from './guardSql';

export class PaletteEnsureConflictError extends Error {
  readonly status = 409;

  constructor(readonly code: 'BRAND_TAKEN' | 'PALETTE_ID_CONFLICT' | 'INVALID_BRAND' | 'INVALID_PALETTE_ID', message: string) {
    super(message);
  }
}

export interface IEnsuredProjectPalette {
  readonly previous: number;
  readonly next: number;
  readonly paletteId: string;
  readonly synced: boolean;
}

/** The active project, full original pass/family/current and actual INSERTs share one transaction. */
export async function ensureProjectPalette(
  db: ISqlDatabase,
  read: TReadProjectIo,
  projectId: string,
  brand: string,
  credentialKey: string,
  now: () => number = Date.now,
  paletteId?: string,
): Promise<IEnsuredProjectPalette> {
  if (!/^[a-f0-9]{64}$/.test(credentialKey) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(brand)) throw new IdentityError('INVALID_REQUEST');
  if (paletteId !== undefined && !PALETTE_ID_RE.test(paletteId)) {
    throw new PaletteEnsureConflictError('INVALID_PALETTE_ID', `invalid palette id "${paletteId}"`);
  }
  const check = await read(); ProjectCataloguePolicy.witness(check.catalogue);
  // Pre-check ownership and GUID uniqueness so callers get a clear 409 instead of a generic SQL abort.
  const projectRow = await db.prepare('SELECT COALESCE(namespace, subdomain) AS ns FROM projects WHERE id=?').bind(projectId).first<{ ns: string }>();
  if (!projectRow) throw new IdentityError('FORBIDDEN');
  const existingBrand = await db.prepare('SELECT id, project_id FROM tile_palettes WHERE brand=?').bind(brand).first<{ id: string; project_id: string }>();
  if (existingBrand && existingBrand.project_id !== projectId) {
    throw new PaletteEnsureConflictError('BRAND_TAKEN', `brand "${brand}" already belongs to another project`);
  }
  if (!existingBrand) {
    if (brand !== projectRow.ns) {
      const issue = paletteBrandIssue(brand);
      if (issue) throw new PaletteEnsureConflictError('INVALID_BRAND', `brand "${brand}": ${issue}`);
      const otherProject = await db.prepare('SELECT id FROM projects WHERE id <> ? AND COALESCE(namespace, subdomain) = ?').bind(projectId, brand).first<{ id: string }>();
      if (otherProject) {
        throw new PaletteEnsureConflictError('BRAND_TAKEN', `brand "${brand}" is already reserved by another project`);
      }
    }
    if (paletteId) {
      const existingId = await db.prepare('SELECT brand FROM tile_palettes WHERE id=?').bind(paletteId).first<{ brand: string }>();
      if (existingId && existingId.brand !== brand) {
        throw new PaletteEnsureConflictError('PALETTE_ID_CONFLICT', `palette id "${paletteId}" already belongs to palette "${existingId.brand}" — generate a new id in mosetta.json`);
      }
    }
  }
  const guard = projectIoGuard(check, projectId), id = crypto.randomUUID();
  const desiredPaletteId = paletteId ?? paletteIdOf();
  const deadline = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs, check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
  try {
    const result = await db.prepare(`${guard.cte}INSERT INTO project_io_palette_ensures(operation_id,project_id,brand,palette_id,credential_key,source_key,previous_generation,authority_json,created_at_ms)
SELECT ?,p.id,?,?,?,c.source_key,c.source_generation,?,t.now_ms ${guard.select.slice('SELECT p.id '.length)}`)
      .bind(...guard.values.slice(0, 4), id, brand, desiredPaletteId, credentialKey, JSON.stringify(check), ...guard.values.slice(4)).run();
    if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
    const row = await db.prepare('SELECT previous_generation,next_generation FROM project_io_palette_ensures WHERE operation_id=?').bind(id)
      .first<{ previous_generation: number; next_generation: number }>();
    const paletteRow = await db.prepare('SELECT id FROM tile_palettes WHERE brand=? AND project_id=?').bind(brand, projectId)
      .first<{ id: string }>();
    const at = now();
    if (!row || !paletteRow || !Number.isSafeInteger(at) || at < check.checkedAtMs || at >= deadline) throw new IdentityError('FORBIDDEN');
    return {
      previous: row.previous_generation,
      next: row.next_generation,
      paletteId: paletteRow.id,
      synced: Boolean(paletteId && paletteRow.id !== paletteId),
    };
  } catch (error) {
    if (error instanceof IdentityError || error instanceof PaletteEnsureConflictError) throw error;
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}
