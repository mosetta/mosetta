// THE CONTRACT every registry adapter keeps — one suite, run against each adapter. An adapter that
// fails it does not go into the platform: this is what "the database can be replaced" means.
import { describe, expect, it } from 'vitest';
import type { IProjectRegistry } from '../../tenancy/src/tenancy';

const alice = { via: 'github', login: 'Alice' };
const bob = { via: 'github', login: 'bob' };

/** a clock that moves one second per record, so "newest first" is decidable */
export function steppingClock() {
  let t = Date.UTC(2026, 8, 27);
  let n = 0;
  return {
    now: () => new Date((t += 1000)).toISOString(),
    newId: () => `id-${++n}`,
  };
}

export function describeRegistryContract(name: string, make: () => Promise<IProjectRegistry> | IProjectRegistry) {
  describe(`${name}: the registry contract`, () => {
    it('a person is created on first sight with a project limit of 0, logins compared case-insensitively', async () => {
      const registry = await make();
      const first = await registry.ensureUser(alice);
      expect(first).toMatchObject({ via: 'github', login: 'alice', projectLimit: 0 });
      const again = await registry.ensureUser({ via: 'GitHub', login: 'ALICE' });
      expect(again.createdAt, 'the same person, not a second record').toBe(first.createdAt);
      expect(await registry.user({ via: 'github', login: 'nobody' })).toBeNull();
    });

    it('creates a project only within the owner\'s limit — unknown people and new people may own none', async () => {
      const registry = await make();
      expect(await registry.create({ subdomain: 'acme', owner: alice })).toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
      await registry.ensureUser(alice);
      expect(await registry.create({ subdomain: 'acme', owner: alice })).toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
      await registry.setProjectLimit(alice, 1);
      const created = await registry.create({ subdomain: 'acme', owner: alice });
      expect(created.ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme-two', owner: alice }), 'one is the limit').toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
    });

    it('a person the registry does not know may own the newcomer\'s limit; a known one keeps their own', async () => {
      const registry = await make();
      expect((await registry.create({ subdomain: 'acme', owner: alice, newcomerLimit: 1 })).ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme-two', owner: alice, newcomerLimit: 1 }), 'one is the newcomer\'s limit')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED', message: 'alice may own 1 project(s)' });
      await registry.setProjectLimit(bob, 0);
      expect(await registry.create({ subdomain: 'bobs', owner: bob, newcomerLimit: 3 }), 'a limit set for a person is theirs, none included')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED', message: 'bob may own 0 project(s)' });
      expect(await registry.create({ subdomain: 'carols', owner: { via: 'github', login: 'carol' }, newcomerLimit: -2 }), 'never below none')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
    });

    it('a created project: provisioning, shared, its own folder of the shared bucket, owned by its creator', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      const { project } = result;
      expect(project).toMatchObject({ subdomain: 'acme', status: 'provisioning', mode: 'shared' });
      expect(project.storage).toEqual({ bucket: null, prefix: `projects/${project.id}/` });
      expect(await registry.bySubdomain('acme')).toEqual(project);
      expect(await registry.byId(project.id)).toEqual(project);
      expect(await registry.members(project.id)).toEqual([{ user: { via: 'github', login: 'alice' }, role: 'owner' }]);
    });

    it('a dedicated project keeps the storage it was given', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'legacy', owner: alice, mode: 'dedicated', status: 'active', storage: { bucket: 'own-bucket', prefix: '' } });
      expect(result).toMatchObject({ ok: true, project: { mode: 'dedicated', status: 'active', storage: { bucket: 'own-bucket', prefix: '' } } });
    });

    it('refuses a malformed or reserved subdomain', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 5);
      for (const subdomain of ['ab', 'Acme', '-acme', 'acme-', 'a--b', 'www', 'cdn', 'auth', 'with.dot', 'x'.repeat(33)]) {
        expect(await registry.create({ subdomain, owner: alice }), subdomain).toMatchObject({ ok: false, code: 'INVALID_SUBDOMAIN' });
      }
    });

    it('a taken subdomain fails whole: no project and no membership for the second owner', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      await registry.setProjectLimit(bob, 1);
      expect((await registry.create({ subdomain: 'acme', owner: alice })).ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme', owner: bob })).toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });
      expect(await registry.listFor(bob)).toEqual([]);
      expect((await registry.create({ subdomain: 'bobs', owner: bob })).ok, 'and bob\'s limit was not spent').toBe(true);
    });

    it('two creates racing within a limit of one: exactly one wins', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const results = await Promise.all([
        registry.create({ subdomain: 'first', owner: alice }),
        registry.create({ subdomain: 'second', owner: alice }),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await registry.listFor(alice)).toHaveLength(1);
    });

    it('lists a person\'s projects with their role, newest first', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 2);
      await registry.setProjectLimit(bob, 1);
      const a1 = await registry.create({ subdomain: 'alpha', owner: alice });
      const b1 = await registry.create({ subdomain: 'bravo', owner: bob });
      const a2 = await registry.create({ subdomain: 'charlie', owner: alice });
      if (!a1.ok || !b1.ok || !a2.ok) throw new Error('setup');
      await registry.setMember(b1.project.id, alice, 'editor');
      const listed = (await registry.listFor({ via: 'github', login: 'ALICE' })).map((m) => [m.project.subdomain, m.role]);
      expect(listed).toEqual([['charlie', 'owner'], ['bravo', 'editor'], ['alpha', 'owner']]);
    });

    it('members: added, re-roled, removed — but a project keeps its last owner', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      const id = result.project.id;
      expect(await registry.setMember(id, bob, 'editor')).toBe(true);
      expect(await registry.setMember(id, bob, 'owner'), 'a role changes in place').toBe(true);
      expect((await registry.members(id)).map((m) => [m.user.login, m.role])).toEqual([['alice', 'owner'], ['bob', 'owner']]);
      expect(await registry.removeMember(id, alice), 'one of two owners may go').toBe(true);
      expect(await registry.removeMember(id, bob), 'the last owner stays').toBe(false);
      expect(await registry.removeMember(id, alice), 'already gone').toBe(false);
      expect(await registry.setMember('no-such-project', bob, 'editor')).toBe(false);
    });

    it('status changes; an unknown project says so', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect(await registry.setStatus(result.project.id, 'active')).toBe(true);
      expect((await registry.bySubdomain('acme'))?.status).toBe('active');
      expect(await registry.setStatus('no-such-project', 'active')).toBe(false);
      expect(await registry.bySubdomain('nothing-here')).toBeNull();
    });

    it('a removed project leaves with its memberships: its address free again, its owner\'s count one less', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      await registry.setMember(result.project.id, bob, 'editor');
      expect(await registry.remove(result.project.id)).toBe(true);
      expect(await registry.byId(result.project.id)).toBeNull();
      expect(await registry.bySubdomain('acme')).toBeNull();
      expect(await registry.listFor(alice)).toEqual([]);
      expect(await registry.listFor(bob)).toEqual([]);
      expect(await registry.remove(result.project.id), 'gone already').toBe(false);
      const again = await registry.create({ subdomain: 'acme', owner: alice });
      expect(again.ok, 'the address and the limit free again').toBe(true);
    });

    it('a public origin is an https origin or nothing; an unknown project says so', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect(result.project.publicOrigin ?? null, 'none at first: the site itself').toBeNull();
      expect(await registry.setPublicOrigin(result.project.id, 'https://www.Acme.com')).toBe(true);
      expect((await registry.bySubdomain('acme'))?.publicOrigin).toBe('https://www.acme.com');
      expect(await registry.setPublicOrigin(result.project.id, 'javascript:alert(1)'), 'not an origin').toBe(false);
      expect(await registry.setPublicOrigin(result.project.id, 'https://acme.com/blog'), 'a path is no origin').toBe(false);
      expect((await registry.bySubdomain('acme'))?.publicOrigin).toBe('https://www.acme.com');
      expect(await registry.setPublicOrigin(result.project.id, null)).toBe(true);
      expect((await registry.bySubdomain('acme'))?.publicOrigin ?? null).toBeNull();
      expect(await registry.setPublicOrigin('no-such-project', null)).toBe(false);
    });

    it('a project\'s icon: none at first, an https address of a picture, none again', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect(result.project.icon ?? null).toBeNull();
      expect(await registry.setIcon(result.project.id, 'https://cdn.example/icons/a.svg')).toBe(true);
      expect((await registry.byId(result.project.id))?.icon).toBe('https://cdn.example/icons/a.svg');
      expect(await registry.setIcon(result.project.id, 'javascript:alert(1)'), 'not an address').toBe(false);
      expect(await registry.setIcon(result.project.id, 'http://cdn.example/a.png'), 'https only').toBe(false);
      expect((await registry.bySubdomain('acme'))?.icon).toBe('https://cdn.example/icons/a.svg');
      expect(await registry.setIcon(result.project.id, null)).toBe(true);
      expect((await registry.bySubdomain('acme'))?.icon ?? null).toBeNull();
      expect(await registry.setIcon('no-such-project', null)).toBe(false);
    });

    it('a project disconnects distributions by namespace; none at first, an empty list connects them all', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect((await registry.bySubdomain('acme'))?.disabledDistributions ?? [], 'every one connected at first').toEqual([]);
      expect(await registry.setDisabledDistributions(result.project.id, ['mosetta-i18n', 'mosetta-blog', 'mosetta-i18n'])).toBe(true);
      expect((await registry.byId(result.project.id))?.disabledDistributions, 'each once, in order').toEqual(['mosetta-blog', 'mosetta-i18n']);
      expect(await registry.setDisabledDistributions(result.project.id, ['Not A Namespace']), 'not a namespace').toBe(false);
      expect((await registry.byId(result.project.id))?.disabledDistributions).toEqual(['mosetta-blog', 'mosetta-i18n']);
      expect(await registry.setDisabledDistributions(result.project.id, [])).toBe(true);
      expect((await registry.byId(result.project.id))?.disabledDistributions ?? []).toEqual([]);
      expect(await registry.setDisabledDistributions('no-such-project', [])).toBe(false);
    });

    it('a project\'s own tile palette: its namespace as the brand, made once, attached to its site, gone with the project', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 2);
      const result = await registry.create({ subdomain: 'acme', namespace: 'acme-shop', owner: alice });
      if (!result.ok) throw new Error(result.message);
      const id = result.project.id;
      expect((await registry.bySubdomain('acme'))?.palettes, 'none at first').toEqual([]);
      expect(await registry.palette('acme-shop')).toBeNull();
      const made = await registry.ensureOwnPalette(id);
      expect(made).toMatchObject({ brand: 'acme-shop', projectId: id });
      expect(await registry.ensureOwnPalette(id), 'the same one on the second call').toEqual(made);
      expect(await registry.palette('acme-shop')).toEqual(made);
      expect((await registry.bySubdomain('acme'))?.palettes, 'attached once').toEqual(['acme-shop']);
      expect((await registry.byId(id))?.palettes).toEqual(['acme-shop']);
      expect((await registry.byNamespace('acme-shop'))?.id, 'found by its namespace').toBe(id);
      expect(await registry.byNamespace('acme'), 'not by its address').toBeNull();
      expect(await registry.ensureOwnPalette('no-such-project')).toBeNull();
      const other = await registry.create({ subdomain: 'other', owner: alice });
      if (!other.ok) throw new Error(other.message);
      expect((await registry.byId(other.project.id))?.palettes, 'another project has none of it').toEqual([]);
      expect(await registry.remove(id)).toBe(true);
      expect(await registry.palette('acme-shop'), 'the palette\'s record went with its project').toBeNull();
      const again = await registry.create({ subdomain: 'acme', namespace: 'acme-shop', owner: alice });
      if (!again.ok) throw new Error(again.message);
      expect((await registry.byId(again.project.id))?.palettes, 'a new project of the same name starts with none').toEqual([]);
    });

    it('another site\'s palette taken as a service: attached served, its own palette never; detached, it goes — a palette taken as code stays', async () => {
      const registry = await make();
      await registry.setProjectLimit(alice, 2);
      const shop = await registry.create({ subdomain: 'shop', owner: alice });
      const helper = await registry.create({ subdomain: 'helper', owner: alice });
      if (!shop.ok || !helper.ok) throw new Error('not created');
      await registry.ensureOwnPalette(shop.project.id);
      await registry.ensureOwnPalette(helper.project.id);
      expect(await registry.attachServed(shop.project.id, 'helper', 'https://helper.example')).toBe(true);
      expect(await registry.bySubdomain('shop')).toMatchObject({ palettes: ['shop', 'helper'], servedPalettes: ['helper'] });
      expect(await registry.attachServed(shop.project.id, 'helper', 'https://helper.example'), 'again: the same attachment').toBe(true);
      expect((await registry.byId(shop.project.id))?.palettes).toEqual(['shop', 'helper']);
      expect(await registry.attachServed(shop.project.id, 'shop', 'https://shop.example'), 'its own palette is its code').toBe(false);
      expect(await registry.attachServed(shop.project.id, 'nobody', 'https://x.example'), 'no such palette').toBe(false);
      expect(await registry.attachServed('no-such-project', 'helper', 'https://helper.example')).toBe(false);
      await registry.detachServed(shop.project.id, 'shop');
      expect((await registry.byId(shop.project.id))?.palettes, 'a palette taken as code is not detached so').toEqual(['shop', 'helper']);
      await registry.detachServed(shop.project.id, 'helper');
      expect(await registry.byId(shop.project.id)).toMatchObject({ palettes: ['shop'], servedPalettes: [] });
    });

    it('a limit is never negative or fractional', async () => {
      const registry = await make();
      expect((await registry.setProjectLimit(alice, -3)).projectLimit).toBe(0);
      expect((await registry.setProjectLimit(alice, 2.7)).projectLimit).toBe(2);
    });
  });
}
