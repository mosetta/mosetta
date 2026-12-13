import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, SqlRegistry } from '../src/tenancy';
import type { IProjectRegistry, ISqlDatabase } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

async function verifyExternalTileHostsContract(registry: IProjectRegistry): Promise<void> {
  const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
  const created = await registry.create({ subdomain: 'alicesite', owner: { id: user.id }, newcomerLimit: 5 });
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const projectId = created.project.id;

  expect(await registry.externalTileHosts.list(projectId)).toEqual([]);

  const added = await registry.externalTileHosts.add(projectId, {
    url: 'https://cdn.alice.dev/ui-kit/',
    label: 'Alice UI',
  });
  expect(added.ok).toBe(true);
  if (!added.ok) return;
  expect(added.host.allowServerActions).toBe(false);
  expect(added.host.enabled).toBe(true);

  const dup = await registry.externalTileHosts.add(projectId, {
    url: 'https://cdn.alice.dev/ui-kit/',
  });
  expect(dup).toMatchObject({ ok: false, code: 'DUPLICATE_URL' });

  const loaded = await registry.bySubdomain('alicesite');
  expect(loaded?.externalTileHosts).toHaveLength(1);
  expect(loaded?.externalTileHosts?.[0].url).toBe('https://cdn.alice.dev/ui-kit/');

  const updated = await registry.externalTileHosts.update(projectId, added.host.id, {
    allowServerActions: true,
    enabled: false,
    label: 'Alice UI v2',
  });
  expect(updated).toMatchObject({
    id: added.host.id,
    allowServerActions: true,
    enabled: false,
    label: 'Alice UI v2',
  });

  const loadedAfterUpdate = await registry.bySubdomain('alicesite');
  expect(loadedAfterUpdate?.externalTileHosts?.[0]).toMatchObject({
    allowServerActions: true,
    enabled: false,
    label: 'Alice UI v2',
  });

  expect(await registry.externalTileHosts.remove(projectId, added.host.id)).toBe(true);
  expect(await registry.externalTileHosts.remove(projectId, added.host.id)).toBe(false);
  expect((await registry.bySubdomain('alicesite'))?.externalTileHosts).toBeUndefined();
}

describe('External tile hosts store (tenancy)', () => {
  it('lists and hydrates 2 or 32 pinned palettes from one catalog in one SQL statement', async () => {
    const sqlite = migrated();
    const inner = d1Like(sqlite);
    let queries = 0;
    const database: ISqlDatabase = {
      ...inner,
      prepare: (sql) => {
        queries++;
        return inner.prepare(sql);
      },
    };
    const registry = new SqlRegistry(database);
    try {
      const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'scale', login: 'owner' });
      const result = await registry.create({ subdomain: 'catalog-scale', owner: { id: user.id }, newcomerLimit: 5 });
      if (!result.ok) throw new Error('expected project');
      const { id } = result.project;
      let i = 0;
      for (const count of [2, 32]) {
        for (; i < count; i++) {
          const pin = { palette: `palette-${i}`, version: '1.0.0', integrity: `sha256-${'a'.repeat(43)}=` };
          expect(await registry.externalTileHosts.add(id, { url: 'https://code.example/platform/', pin })).toMatchObject({ ok: true });
        }
        let before = queries;
        expect(await registry.externalTileHosts.list(id)).toHaveLength(count);
        expect(queries - before).toBe(1);
        before = queries;
        expect((await registry.byId(id))?.externalTileHosts).toHaveLength(count);
        expect(queries - before).toBe(1);
      }
    } finally {
      sqlite.close();
    }
  });

  it('supports CRUD and project hydration in MemoryRegistry', async () => {
    await verifyExternalTileHostsContract(new MemoryRegistry());
  });

  it('supports CRUD, uniqueness, and cascade removal in SqlRegistry + CachedRegistry', async () => {
    const db = migrated();
    const sql = new SqlRegistry(d1Like(db));
    const cached = new CachedRegistry(sql);
    await verifyExternalTileHostsContract(cached);

    // Ensure project removal cleans up attached external hosts cleanly.
    const project = await sql.bySubdomain('alicesite');
    expect(project).not.toBeNull();
    if (project) {
      await sql.externalTileHosts.add(project.id, { url: 'https://cdn.bob.dev/tiles/' });
      expect(await sql.remove(project.id)).toBe(true);
      expect(await sql.externalTileHosts.list(project.id)).toEqual([]);
    }
  });
});
