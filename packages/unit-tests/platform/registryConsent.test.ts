import { describe, expect, it } from 'vitest';
import { RegistryIdentityConsent } from '../../host-platform/src/host-platform';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IStoreConnector } from '../../stores/src/stores';

async function fixture() {
  const registry = new MemoryRegistry();
  const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice', login: 'Alice' });
  const bob = await registry.signIn({ issuer: 'https://oidc.test', subject: 'bob', login: 'Bob' });
  await registry.setProjectLimit(alice, 2);
  const made = await registry.create({ subdomain: 'journal', owner: alice, status: 'active' });
  const other = await registry.create({ subdomain: 'guide', owner: alice, status: 'active', mode: 'dedicated' });
  if (!made.ok || !other.ok) throw new Error('fixture projects');
  const providers: IStoreConnector[] = [{ name: 'platform', source: 'platform', store: 'public-code', intent: 'read',
    connector: { transport: 'web', url: 'https://platform.test/' } }];
  let available = true;
  let calls = 0;
  const catalogue = new ProjectPermissionCatalogues(() => {
    calls += 1;
    return Promise.resolve(available ? Response.json({ version: 1, palettes: {} }) : new Response(null, { status: 503 }));
  });
  const source = new RegistryIdentityConsent(registry, () => providers, catalogue,
    { projectsDomain: 'projects.test', platformDomain: 'platform.test', cabinetOrigin: 'https://cabinet.test' });
  return { registry, alice, bob, source, project: made.project, dedicated: other.project, catalogue, providers,
    calls: () => calls, fail: () => {
      available = false;
    } };
}

describe('registry-backed consent proposals', () => {
  it('expands role templates into finite current operations and scopes for each explicitly selected project', async () => {
    const f = await fixture();
    const all = await f.source.templates(f.alice.id, 'https://api.platform.test/mcp');
    expect(new Set(all.map((one) => one.projectId))).toEqual(new Set([f.project.id, f.dedicated.id]));
    const owner = all.find((one) => one.projectId === f.project.id && one.name === 'Owner');
    expect(owner?.may).toContainEqual({ projectId: f.project.id, permission: 'content.read', scopeId: 'common' });
    expect(owner?.may).toContainEqual({ projectId: f.project.id, permission: 'secrets.manage', scopeId: '*' });
    expect(all.flatMap((one) => one.may).some((one) => one.permission === '*')).toBe(false);
    expect(await f.source.templates(f.bob.id)).toEqual([]);
    const before = f.calls();
    f.fail();
    await expect(f.source.templates(f.alice.id)).rejects.toMatchObject({ status: 503 });
    expect(f.calls()).toBeGreaterThan(before);
  });

  it('uses the resource origin to select current member projects, including a configured public origin', async () => {
    const f = await fixture();
    await f.registry.setPublicOrigin(f.project.id, 'https://blog.example');
    for (const resource of ['https://journal.projects.test/mcp', 'https://blog.example/api']) {
      const templates = await f.source.templates(f.alice.id, resource);
      expect(templates.length).toBeGreaterThan(0);
      expect(templates.every((one) => one.projectId === f.project.id)).toBe(true);
    }
    expect(await f.source.templates(f.alice.id, 'https://unknown.test/mcp')).toEqual([]);
    await f.registry.setStatus(f.project.id, 'suspended');
    expect(await f.source.templates(f.alice.id, 'https://journal.projects.test/mcp')).toEqual([]);
  });

  it('offers a member only whole templates covered by their current roles', async () => {
    const f = await fixture();
    const state = await f.registry.roleState(f.project.id, [f.bob.id]);
    const entries = await f.catalogue.read(f.providers);
    const assigned = await f.registry.changeRoles(f.project.id, state!.revision, { userId: f.alice.id },
      { do: 'assign', roleId: 'editor', userId: f.bob.id }, entries);
    expect(assigned.ok).toBe(true);
    const proposals = await f.source.templates(f.bob.id);
    expect(proposals.map((one) => one.name)).toEqual(['Editor']);
    expect(proposals.flatMap((one) => one.may).some((one) => one.permission === 'secrets.manage')).toBe(false);
    expect(proposals.flatMap((one) => one.may)).toContainEqual({ projectId: f.project.id, permission: 'content.edit', scopeId: 'common' });
  });

  it('trusts only exact active project origins or the configured first-party cabinet', async () => {
    const f = await fixture();
    expect(await f.source.browser('https://journal.projects.test', f.project.id)).toBe(true);
    expect(await f.source.browser('https://guide.platform.test', f.dedicated.id)).toBe(true);
    expect(await f.source.browser('https://cabinet.test')).toBe(true);
    for (const origin of ['https://evil.test', 'https://journal.projects.test.evil.test', 'https://journal.projects.test/path', 'https://journal.projects.test:8443'])
      expect(await f.source.browser(origin, f.project.id)).toBe(false);
    expect(await f.source.browser('https://journal.projects.test', f.dedicated.id)).toBe(false);
    expect(await f.source.browser('https://journal.projects.test')).toBe(false);
    await f.registry.setPublicOrigin(f.project.id, 'https://blog.example');
    expect(await f.source.browser('https://blog.example', f.project.id)).toBe(true);
    await f.registry.setStatus(f.project.id, 'suspended');
    expect(await f.source.browser('https://blog.example', f.project.id)).toBe(false);
  });

  it('skips deleting, retired, and non-matching projects before per-project byId lookups', async () => {
    const f = await fixture();
    await f.registry.setProjectLimit(f.alice, 60);
    const retiredIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const created = await f.registry.create({ subdomain: `old-site-${i}`, owner: f.alice, status: 'active' });
      if (!created.ok) throw new Error('retired fixture');
      await f.registry.setStatus(created.project.id, 'deleting');
      retiredIds.push(created.project.id);
    }
    expect((await f.registry.listFor(f.alice)).map((m) => m.project.id)).toEqual(
      expect.not.arrayContaining(retiredIds),
    );

    // Even if a custom registry still returns deleting/retired projects from listFor(),
    // consent template expansion must never issue N+1 byId() calls for them.
    const rawList = await f.registry.listFor(f.alice);
    const syntheticMemberships = [
      ...rawList,
      ...retiredIds.map((id, i) => ({
        project: { ...f.project, id, subdomain: `old-site-${i}`, status: 'deleting' as const, retired: true },
        grants: [{ roleId: 'owner' }],
      })),
    ];
    let byIdCalls = 0;
    const countingRegistry = Object.create(f.registry) as typeof f.registry;
    countingRegistry.listFor = () => Promise.resolve(syntheticMemberships);
    countingRegistry.byId = async (id: string) => {
      byIdCalls += 1;
      return f.registry.byId(id);
    };
    const countingSource = new RegistryIdentityConsent(countingRegistry, () => f.providers, f.catalogue,
      { projectsDomain: 'projects.test', platformDomain: 'platform.test', cabinetOrigin: 'https://cabinet.test' });

    const all = await countingSource.templates(f.alice.id, 'https://api.platform.test/mcp');
    expect(byIdCalls).toBe(2);
    expect(new Set(all.map((one) => one.projectId))).toEqual(new Set([f.project.id, f.dedicated.id]));

    byIdCalls = 0;
    const single = await countingSource.templates(f.alice.id, 'https://journal.projects.test/mcp');
    expect(byIdCalls).toBe(1);
    expect(new Set(single.map((one) => one.projectId))).toEqual(new Set([f.project.id]));
  });
});
