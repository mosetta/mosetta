import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import {
  MemoryRegistry,
  PaletteEnsureConflictError,
  SqlRegistry,
  TenancyError,
  TenancyStorageError,
} from '../src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../src/tenancy';
import { PaletteClaimPolicy } from '../src/palettePolicy';
import { ResourceAuthorityCodec } from '../src/resources/authorityCodec';
import type { IResourceAuthorityCheck } from '../src/resources/model';
import { d1Like, migrated } from './sqlite';

function sampleAuthorityCheck(overrides: Partial<IResourceAuthorityCheck> = {}): IResourceAuthorityCheck {
  return {
    catalogue: {
      sourceKey: 'a'.repeat(64),
      sourceGeneration: 1,
      revision: 1,
      hash: 'b'.repeat(64),
    },
    proof: {
      issuer: 'https://auth.example.test',
      audience: 'mosetta:test',
      personId: 'u_alice',
      sessionId: 'sess_1',
      tokenId: 'tok_1',
      kind: 'session',
      issuedAt: 1000,
      expiresAt: 2000,
      via: ['session'],
    },
    accessRevision: 1,
    checkedAtMs: 1000,
    decisionDeadlineMs: 2000,
    sourceDeadlineMs: 3000,
    cacheable: true,
    ceilingDigest: 'c'.repeat(64),
    ...overrides,
  };
}

describe('TenancyError hierarchy', () => {
  it('PaletteEnsureConflictError extends TenancyError and AppError with preserved fields', () => {
    const cause = new Error('unique constraint failed: tile_palettes.id');
    const error = new PaletteEnsureConflictError('PALETTE_ID_CONFLICT', 'palette id conflict', {
      parentError: cause,
      details: { paletteId: 'pal_12345678' },
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(TenancyError);
    expect(error).toBeInstanceOf(PaletteEnsureConflictError);
    expect(AppError.isAnyAppError(error)).toBe(true);
    expect(AppError.isAppError<PaletteEnsureConflictError>(error, 'TENANCY_PALETTE_CONFLICT')).toBe(true);
    expect(error.status).toBe(409);
    expect(error.code).toBe('PALETTE_ID_CONFLICT');
    expect(error.exposure).toBe('public');
    expect(error.message).toBe('palette id conflict');
    expect(error.parentError).toBe(cause);
    expect(error.details).toEqual({ paletteId: 'pal_12345678' });
  });

  it('TenancyStorageError extends TenancyError and AppError with internal exposure and parentError', () => {
    const cause = new Error('SQLITE_BUSY');
    const error = new TenancyStorageError('ensuring palette "acme" failed', {
      parentError: cause,
      details: { brand: 'acme' },
    });

    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(TenancyError);
    expect(AppError.isAppError<TenancyStorageError>(error, 'TENANCY_STORAGE_ERROR')).toBe(true);
    expect(error.status).toBe(500);
    expect(error.code).toBe('STORAGE_ERROR');
    expect(error.exposure).toBe('internal');
    expect(error.retryable).toBe(true);
    expect(error.parentError).toBe(cause);
  });

  it('SqlRegistry.ensurePalette wraps unexpected batch failures in TenancyStorageError preserving parentError', async () => {
    const raw = migrated();
    try {
      const base = d1Like(raw);
      const registry = new SqlRegistry(base);
      const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
      const created = await registry.create({ subdomain: 'alpha', owner: alice, newcomerLimit: 1 });
      if (!created.ok) throw new Error(created.message);

      const batchBoom = new Error('disk I/O error');
      const failingDb: ISqlDatabase = {
        prepare: (sql: string): ISqlStatement => base.prepare(sql),
        batch: () => Promise.reject(batchBoom),
      };
      const failingRegistry = new SqlRegistry(failingDb);

      let caught: unknown;
      try {
        await failingRegistry.ensurePalette(created.project.id, 'custom-brand');
      } catch (error) {
        caught = error;
      }
      expect(AppError.isAppError<TenancyStorageError>(caught, 'TENANCY_STORAGE_ERROR')).toBe(true);
      expect((caught as TenancyStorageError).parentError).toBe(batchBoom);
    } finally {
      raw.close();
    }
  });
});

describe('PaletteClaimPolicy', () => {
  it('validates palette IDs, brand claims, namespace ownership, and maps conflicts to PaletteEnsureConflictError', () => {
    const badId = PaletteClaimPolicy.validatePaletteId('bad');
    expect(badId?.code).toBe('INVALID_PALETTE_ID');
    const badIdError = PaletteClaimPolicy.toConflictError(badId!);
    expect(AppError.isAppError<PaletteEnsureConflictError>(badIdError, 'TENANCY_PALETTE_CONFLICT')).toBe(true);
    expect(badIdError.status).toBe(409);

    const reserved = PaletteClaimPolicy.validateNewBrand('mosetta-core', 'acme');
    expect(reserved?.code).toBe('INVALID_BRAND');
    expect(PaletteClaimPolicy.validateNewBrand('mosetta-core', 'mosetta-core')).toBeNull();

    const nsConflict = PaletteClaimPolicy.checkNamespaceOwner('proj_other', 'proj_me', 'other');
    expect(nsConflict?.code).toBe('BRAND_TAKEN');
    expect(PaletteClaimPolicy.checkNamespaceOwner('proj_me', 'proj_me', 'me')).toBeNull();

    const idConflict = PaletteClaimPolicy.checkPaletteIdConflict('other-brand', 'my-brand', 'pal_12345678');
    expect(idConflict?.code).toBe('PALETTE_ID_CONFLICT');
    expect(PaletteClaimPolicy.toConflictError(idConflict!).code).toBe('PALETTE_ID_CONFLICT');
  });
});

describe('ResourceAuthorityCodec', () => {
  it('sanitizes valid authority checks and strips unexpected extra fields', () => {
    const check = sampleAuthorityCheck();
    const polluted = {
      ...check,
      rawToken: 'secret-jwt',
      proof: { ...check.proof, rawJwt: 'do-not-keep' },
    } as unknown as IResourceAuthorityCheck;

    const clean = ResourceAuthorityCodec.sanitize(polluted, 'INVALID_REQUEST');
    expect(clean).toEqual(check);
    expect('rawToken' in clean).toBe(false);
    expect('rawJwt' in clean.proof).toBe(false);

    const serialized = ResourceAuthorityCodec.serialize(polluted);
    expect(serialized).not.toContain('secret-jwt');
    expect(serialized).not.toContain('do-not-keep');
  });

  it('rejects malformed authority checks with the requested IdentityError code', () => {
    const badDeadlines = sampleAuthorityCheck({ sourceDeadlineMs: 500 });
    expect(() => ResourceAuthorityCodec.sanitize(badDeadlines, 'INVALID_REQUEST'))
      .toThrowError(IdentityError);
    try {
      ResourceAuthorityCodec.sanitize(badDeadlines, 'IDENTITY_UNAVAILABLE');
    } catch (error) {
      expect((error as IdentityError).code).toBe('IDENTITY_UNAVAILABLE');
    }

    const badCatalogue = {
      ...sampleAuthorityCheck(),
      catalogue: { ...ProjectCataloguePolicy.witness(sampleAuthorityCheck().catalogue), hash: 'short' },
    };
    expect(() => ResourceAuthorityCodec.sanitize(badCatalogue, 'INVALID_REQUEST'))
      .toThrowError(IdentityError);
  });
});

describe('MemoryRegistry served-palette cleanup on project removal', () => {
  it('cleans up served palette references when a publisher project is removed', async () => {
    const registry = new MemoryRegistry();
    const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
    const pub = await registry.create({ subdomain: 'publisher', owner: alice, newcomerLimit: 2 });
    const consumer = await registry.create({ subdomain: 'consumer', owner: alice, newcomerLimit: 2 });
    if (!pub.ok || !consumer.ok) throw new Error('expected project creation to succeed');

    await registry.ensureOwnPalette(pub.project.id);
    expect(await registry.attachServed(consumer.project.id, 'publisher', 'https://publisher.example')).toBe(true);
    const before = await registry.byId(consumer.project.id);
    expect(before?.servedPalettes).toEqual(['publisher']);

    expect(await registry.remove(pub.project.id)).toBe(true);
    const after = await registry.byId(consumer.project.id);
    expect(after?.palettes).toEqual([]);
    expect(after?.servedPalettes).toEqual([]);
  });
});
