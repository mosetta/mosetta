import { afterEach, describe, expect, it } from 'vitest';
import { SqlProjectPaletteEnsurer } from '../../tenancy/src/projectIo/sqlEnsurePalette';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';

afterEach(cleanupProjectIo);
describe('atomic authorized own-palette producer', () => {
  it('records only its own attachment generation and is naturally idempotent at the domain level', async () => {
    const f = await projectIoFixture();
    const first = await new SqlProjectPaletteEnsurer(f.sql, f.read, f.now).ensure({
      projectId: f.projectId,
      brand: 'project',
      credentialKey: f.operation.credentialKey,
    });
    expect(first.next).toBe(first.previous + 1);
    const again = await new SqlProjectPaletteEnsurer(f.sql, () => f.authority.read(), f.now).ensure({
      projectId: f.projectId,
      brand: 'project',
      credentialKey: f.operation.credentialKey,
    });
    expect(again.previous).toBe(first.next); expect(again.next).toBe(first.next);
    expect(f.db.prepare('SELECT * FROM tile_palettes').all()).toHaveLength(1);
    expect(f.db.prepare('SELECT * FROM palette_attachments').all()).toHaveLength(1);
  });
  it('re-reads authority when the same first attachment commits after the draft authorization read', async () => {
    const f = await projectIoFixture(10_000, 'program', 'code.edit');
    const input = { projectId: f.projectId, brand: 'project', credentialKey: f.operation.credentialKey };
    const winner = new SqlProjectPaletteEnsurer(f.sql, () => f.authority.read(), f.now);
    let reads = 0;
    const loser = new SqlProjectPaletteEnsurer(f.sql, async () => {
      const current = await f.authority.read();
      if (++reads === 1) await winner.ensure(input);
      return current;
    }, f.now);

    const gen = f.initial.catalogue.sourceGeneration;
    const both = await loser.ensure({ ...input, draftCatalogue: f.initial.catalogue });
    expect(both).toMatchObject({ concurrentAttachmentFrom: gen, previous: gen + 1, next: gen + 1 });
    expect(reads).toBe(2);
    expect(f.db.prepare('SELECT next_generation FROM project_io_palette_ensures ORDER BY previous_generation').all())
      .toEqual([{ next_generation: gen + 1 }, { next_generation: gen + 1 }]);
  });
  it('requires a live credential on the second authorization even when the attachment receipt matches', async () => {
    const f = await projectIoFixture(10_000, 'program', 'code.edit');
    const input = { projectId: f.projectId, brand: 'project', credentialKey: f.operation.credentialKey };
    const winner = new SqlProjectPaletteEnsurer(f.sql, () => f.authority.read(), f.now);
    let reads = 0;
    const loser = new SqlProjectPaletteEnsurer(f.sql, async () => {
      reads++;
      const current = await f.authority.read();
      await winner.ensure(input);
      f.db.prepare('UPDATE identity_sessions SET revoked_at=1 WHERE id=?').run(f.tokens.sessionId);
      return current;
    }, f.now);

    await expect(loser.ensure({ ...input, draftCatalogue: f.initial.catalogue })).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(reads).toBe(2);
    expect(f.db.prepare('SELECT operation_id FROM project_io_palette_ensures').all()).toHaveLength(1);
  });
  it.each(['deletion', 'grant', 'role', 'source'] as const)('has no palette or attachment when %s wins after the preliminary read', async (change) => {
    const f = await projectIoFixture(); f.hook(() => {
      if (change === 'deletion') f.db.prepare('UPDATE projects SET status=\'deleting\' WHERE id=?').run(f.projectId);
      if (change === 'grant') f.db.prepare('UPDATE identity_grants SET revoked_at=1 WHERE session_id=?').run(f.tokens.sessionId);
      if (change === 'role') f.db.prepare('UPDATE project_access_versions SET revision=revision+1 WHERE project_id=?').run(f.projectId);
      if (change === 'source') f.db.prepare('UPDATE projects SET storage_prefix=\'changed/\' WHERE id=?').run(f.projectId);
    });
    await expect(new SqlProjectPaletteEnsurer(f.sql, f.read, f.now).ensure({
      projectId: f.projectId,
      brand: 'project',
      credentialKey: f.operation.credentialKey,
    })).rejects.toMatchObject({ status: 403 });
    expect(f.db.prepare('SELECT * FROM tile_palettes').all()).toHaveLength(0);
    expect(f.db.prepare('SELECT * FROM palette_attachments').all()).toHaveLength(0);
  });
});
