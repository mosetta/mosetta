import { afterEach, describe, expect, it } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { SqlProjectResourceCatalogues, SqlRegistry } from '../src/tenancy';

const openDatabases: ReturnType<typeof migrated>[] = [];

afterEach(() => {
  for (const raw of openDatabases.splice(0)) raw.close();
});

describe('SqlProjectResourceCatalogues.lookupSource', () => {
  it('distinguishes missing projects, uncatalogued rows, and active catalogued projects in one query', async () => {
    const raw = migrated();
    openDatabases.push(raw);
    const db = d1Like(raw);
    const registry = new SqlRegistry(db);
    const catalogues = new SqlProjectResourceCatalogues(db);

    const owner = await registry.signIn({ issuer: 'https://oidc.test', subject: 'sub-1', login: 'owner' });
    await registry.setProjectLimit(owner, 3);
    const created = await registry.create({ subdomain: 'alpha', owner });
    if (!created.ok) throw new Error('Expected project creation to succeed');
    const projectId = created.project.id;
    await registry.setStatus(projectId, 'active');
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(projectId);

    // Missing project
    expect(await catalogues.lookupSource('00000000-0000-0000-0000-000000000000')).toEqual({ kind: 'missing' });
    await expect(catalogues.source('00000000-0000-0000-0000-000000000000')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Active, ready, catalogued project
    const found = await catalogues.lookupSource(projectId);
    expect(found.kind).toBe('found');
    if (found.kind === 'found') {
      expect(found.source.project.id).toBe(projectId);
      expect(found.source.project.status).toBe('active');
      expect(found.source.project.ready).toBe(true);
      expect(found.source.project.retired).toBe(false);
    }

    // Existing project without a project_resource_catalogues row (e.g. partial/corrupt state)
    raw.prepare('DELETE FROM project_resource_catalogues WHERE project_id = ?').run(projectId);
    const uncatalogued = await catalogues.lookupSource(projectId);
    expect(uncatalogued.kind).toBe('uncatalogued');
    if (uncatalogued.kind === 'uncatalogued') {
      expect(uncatalogued.project.id).toBe(projectId);
      expect(uncatalogued.project.status).toBe('active');
      expect(uncatalogued.project.ready).toBe(true);
    }
    await expect(catalogues.source(projectId)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
});
