import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, SqlRegistry } from '../src/tenancy';
import type { IProjectRegistry } from '../src/tenancy';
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
