import { Errors } from '@mosetta/core';
import { PALETTE_ID_RE, paletteBrandIssue } from './model';
import type { IPaletteRecord } from './model';
import type { TEnsurePaletteResult } from './registry';
import { PaletteEnsureConflictError } from './errors';
import type { TPaletteEnsureConflictCode } from './errors';

export type TPaletteClaimFailure = Extract<TEnsurePaletteResult, { readonly ok: false }>;

export interface IPaletteConflictFailure {
  readonly ok: false;
  readonly code: TPaletteEnsureConflictCode;
  readonly message: string;
}

/** Shared palette brand and GUID claim validation for SQL, memory, and Project I/O adapters. */
export class PaletteClaimPolicy {
  static validatePaletteId(paletteId: string | undefined): IPaletteConflictFailure | null {
    if (paletteId !== undefined && !PALETTE_ID_RE.test(paletteId)) {
      return { ok: false, code: 'INVALID_PALETTE_ID', message: `invalid palette id "${paletteId}"` };
    }
    return null;
  }

  static checkExistingBrand(existing: Pick<IPaletteRecord, 'projectId'>, projectId: string, brand: string): IPaletteConflictFailure | null {
    if (existing.projectId !== projectId) {
      return { ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" already belongs to another project` };
    }
    return null;
  }

  static validateNewBrand(
    brand: string,
    projectNamespace: string,
    options?: { readonly allowPlatformReserved?: boolean },
  ): IPaletteConflictFailure | null {
    if (brand === projectNamespace) return null;
    const issue = paletteBrandIssue(brand, options);
    return issue ? { ok: false, code: 'INVALID_BRAND', message: `brand "${brand}": ${issue}` } : null;
  }

  static checkNamespaceOwner(ownerProjectId: string | null, projectId: string, brand: string): IPaletteConflictFailure | null {
    if (ownerProjectId && ownerProjectId !== projectId) {
      return { ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" is already reserved by another project` };
    }
    return null;
  }

  static checkPaletteIdConflict(existingBrand: string | null, brand: string, paletteId: string): IPaletteConflictFailure | null {
    if (existingBrand && existingBrand !== brand) {
      return {
        ok: false,
        code: 'PALETTE_ID_CONFLICT',
        message: `palette id "${paletteId}" already belongs to palette "${existingBrand}" — generate a new palette id`,
      };
    }
    return null;
  }

  static toConflictError(failure: IPaletteConflictFailure): PaletteEnsureConflictError {
    switch (failure.code) {
      case 'BRAND_TAKEN':
      case 'PALETTE_ID_CONFLICT':
      case 'INVALID_BRAND':
      case 'INVALID_PALETTE_ID':
        return new PaletteEnsureConflictError(failure.code, failure.message);
      default:
        return Errors.assertNever(failure.code);
    }
  }
}
