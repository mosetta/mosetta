import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { apiPaletteProject } from '../../host-platform/src/platform/apiHost';
import { isPlatformReservedPaletteBrand, MemoryRegistry, paletteBrandIssue, REGISTRY_MIGRATIONS, SqlRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRegistry, ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';

function nodeSqliteDatabase(): ISqlDatabase {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of REGISTRY_MIGRATIONS) {
    db.exec(migration.sql);
  }
  const stmt = (sql: string, values: unknown[] = []): ISqlStatement => ({
    bind: (...next: unknown[]) => stmt(sql, next),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values as never[]) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as never[]) as T[] }),
    run: () => {
      const result = db.prepare(sql).run(...values as never[]);
      return Promise.resolve({ meta: { changes: Number(result.changes) } });
    },
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (statements) => {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const s of statements) results.push(await s.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function runSuite(label: string, makeRegistry: () => IProjectRegistry) {
  describe(`palette GUIDs and multi-brand palettes (${label})`, () => {
    it('supports multiple distinct brands per project, resyncs mismatched GUIDs, and rejects conflicts', async () => {
      const registry = makeRegistry();
      const alice = await registry.signIn({ issuer: 'https://id.example', subject: 'alice', login: 'alice' });
      const bob = await registry.signIn({ issuer: 'https://id.example', subject: 'bob', login: 'bob' });
      await registry.setProjectLimit(alice, 5);
      await registry.setProjectLimit(bob, 5);

      const acme = await registry.create({ subdomain: 'acme', owner: alice, status: 'active' });
      const other = await registry.create({ subdomain: 'other', owner: bob, status: 'active' });
      if (!acme.ok || !other.ok) throw new Error('failed to create projects');

      // Project's own default palette
      const own = await registry.ensurePalette(acme.project.id, 'acme', 'pal_11111111111111111111111111111111');
      expect(own).toMatchObject({ ok: true, synced: false, palette: { id: 'pal_11111111111111111111111111111111', brand: 'acme', projectId: acme.project.id } });

      // Second distinct brand palette owned by the SAME project
      const checkout = await registry.ensurePalette(acme.project.id, 'acme-checkout', 'pal_22222222222222222222222222222222');
      expect(checkout).toMatchObject({ ok: true, synced: false, palette: { id: 'pal_22222222222222222222222222222222', brand: 'acme-checkout', projectId: acme.project.id } });
      expect((await registry.byId(acme.project.id))?.palettes).toEqual(['acme', 'acme-checkout']);
      expect(await registry.paletteById('pal_22222222222222222222222222222222')).toMatchObject({ brand: 'acme-checkout', projectId: acme.project.id });

      // Resync: publishing with the same brand and a different local GUID returns canonical server GUID + synced: true
      const resynced = await registry.ensurePalette(acme.project.id, 'acme-checkout', 'pal_99999999999999999999999999999999');
      expect(resynced).toMatchObject({ ok: true, synced: true, palette: { id: 'pal_22222222222222222222222222222222', brand: 'acme-checkout' } });

      // Copy-paste protection: reusing an existing paletteId for a DIFFERENT brand is refused
      const idConflict = await registry.ensurePalette(acme.project.id, 'acme-widgets', 'pal_22222222222222222222222222222222');
      expect(idConflict).toMatchObject({ ok: false, code: 'PALETTE_ID_CONFLICT' });

      // Cross-project protection: claiming a brand owned by another project or matching another project's namespace is refused
      expect(await registry.ensurePalette(other.project.id, 'acme-checkout', 'pal_33333333333333333333333333333333')).toMatchObject({ ok: false, code: 'BRAND_TAKEN' });
      expect(await registry.ensurePalette(acme.project.id, 'other', 'pal_44444444444444444444444444444444')).toMatchObject({ ok: false, code: 'BRAND_TAKEN' });

      // Reserved platform brands are rejected
      expect(await registry.ensurePalette(acme.project.id, 'mosetta-evil')).toMatchObject({ ok: false, code: 'INVALID_BRAND' });

      // apiPaletteProject resolves existing multi-brand palettes and new brands for hinted projects
      expect((await apiPaletteProject(registry, 'acme-checkout'))?.id).toBe(acme.project.id);
      expect((await apiPaletteProject(registry, 'acme-checkout', 'acme'))?.id).toBe(acme.project.id);
      expect(await apiPaletteProject(registry, 'acme-checkout', 'other')).toBeNull();
      expect((await apiPaletteProject(registry, 'acme-new', 'acme'))?.id).toBe(acme.project.id);
      expect(await apiPaletteProject(registry, 'other', 'acme')).toBeNull();
    });

    it('gates platform-reserved @mosetta/* brand claims behind explicit allowPlatformReserved', async () => {
      const registry = makeRegistry();
      const op = await registry.signIn({ issuer: 'https://id.example', subject: 'op', login: 'operator' });
      await registry.setProjectLimit(op, 5);
      const cabinet = await registry.create({ subdomain: 'actual-cabinet', namespace: 'cabinet', owner: op, status: 'active' });
      if (!cabinet.ok) throw new Error('failed to create cabinet');

      expect(paletteBrandIssue('@mosetta/cabinet')).toBeTruthy();
      expect(paletteBrandIssue('@mosetta/cabinet', { allowPlatformReserved: true })).toBeNull();
      expect(paletteBrandIssue('@mosetta/bad--name', { allowPlatformReserved: true })).toBeTruthy();
      expect(isPlatformReservedPaletteBrand('@mosetta/cabinet')).toBe(true);
      expect(isPlatformReservedPaletteBrand('@mosetta/docs')).toBe(true);
      expect(isPlatformReservedPaletteBrand('mosetta-evil')).toBe(true);
      expect(isPlatformReservedPaletteBrand('cabinet')).toBe(true);
      expect(isPlatformReservedPaletteBrand('@acme/shop')).toBe(false);
      expect(isPlatformReservedPaletteBrand('BAD--NAME')).toBe(false);

      expect(await registry.ensurePalette(cabinet.project.id, '@mosetta/cabinet')).toMatchObject({ ok: false, code: 'INVALID_BRAND' });
      expect(await apiPaletteProject(registry, '@mosetta/cabinet', 'cabinet')).toBeNull();
      expect((await apiPaletteProject(registry, '@mosetta/cabinet', 'cabinet', { allowPlatformReserved: true }))?.id).toBe(cabinet.project.id);

      const claimed = await registry.ensurePalette(cabinet.project.id, '@mosetta/cabinet', undefined, { allowPlatformReserved: true });
      expect(claimed).toMatchObject({ ok: true, palette: { brand: '@mosetta/cabinet', projectId: cabinet.project.id } });
      expect((await apiPaletteProject(registry, '@mosetta/cabinet'))?.id).toBe(cabinet.project.id);
    });
  });
}

runSuite('MemoryRegistry', () => new MemoryRegistry());
runSuite('SqlRegistry', () => new SqlRegistry(nodeSqliteDatabase()));
