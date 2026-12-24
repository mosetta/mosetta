// THE CONTRACT every registry adapter keeps — one suite, run against each adapter. An adapter that
// fails it does not go into the platform: this is what "the database can be replaced" means.
import { describe, expect, it } from 'vitest';
import { signedPerson, assignRole, roleChange } from './roleSetup';
import type { IProjectRecord, IProjectRegistry } from '../src/tenancy';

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
    it('a sign-in names a person by the provider\'s own id for them: a new one the first time, the same one however they are called since', async () => {
      const registry = await make();
      const first = await registry.signIn({ issuer: 'github', subject: '583231', login: 'Alice' });
      expect(first).toMatchObject({ via: 'github', login: 'alice', projectLimit: null });
      expect(first.id).toMatch(/^u_/);
      const renamed = await registry.signIn({ issuer: 'github', subject: '583231', login: 'alice-smith' });
      expect(renamed, 'the same person under a new login').toMatchObject({ id: first.id, login: 'alice-smith', createdAt: first.createdAt });
      const squatter = await registry.signIn({ issuer: 'github', subject: '999', login: 'alice' });
      expect(squatter.id, 'whoever takes the login she left is somebody else').not.toBe(first.id);
      expect(await registry.user({ id: first.id })).toMatchObject({ login: 'alice-smith' });
      expect(await registry.user({ id: 'u_nobody' })).toBeNull();
      const elsewhere = await registry.signIn({ issuer: 'google', subject: '583231', login: 'alice' });
      expect(elsewhere.id, 'another provider\'s id is another provider\'s').not.toBe(first.id);
    });

    it('never claims an unbound record by a matching display name', async () => {
      const registry = await make();
      const invited = await registry.personAt('GitHub', 'Bob');
      expect(invited).toMatchObject({ via: 'github', login: 'bob', projectLimit: null });
      expect((await registry.personAt('github', 'BOB')).id, 'named twice, one person').toBe(invited.id);
      const came = await registry.signIn({ issuer: 'github', subject: '42', login: 'bob' });
      expect(came.id, 'a matching display name does not prove an external identity').not.toBe(invited.id);
      const other = await registry.signIn({ issuer: 'github', subject: '43', login: 'bob' });
      expect(other.id).not.toBe(invited.id);
      expect(other.id).not.toBe(came.id);
      expect((await registry.personAt('github', 'bob')).id, 'who came under it last').toBe(other.id);
    });

    it('preserves exact issuer paths and subject case without merging equal names', async () => {
      const registry = await make();
      const first = await registry.signIn({ issuer: 'https://provider.test/Realm', subject: 'User', login: 'same@example.test' });
      const otherRealm = await registry.signIn({ issuer: 'https://provider.test/realm', subject: 'User', login: 'same@example.test' });
      const otherSubject = await registry.signIn({ issuer: 'https://provider.test/Realm', subject: 'user', login: 'same@example.test' });
      expect(new Set([first.id, otherRealm.id, otherSubject.id]).size).toBe(3);
      expect((await registry.signIn({ issuer: 'https://provider.test/Realm', subject: 'User', login: 'renamed' })).id).toBe(first.id);
    });

    it('creates a project only within the owner\'s limit — a person nobody set one for may own none unless newcomers may', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      expect(await registry.create({ subdomain: 'acme', owner: { id: 'u_nobody' } }), 'nobody the registry knows').toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
      expect(await registry.create({ subdomain: 'acme', owner: alice })).toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
      await registry.setProjectLimit(alice, 1);
      const created = await registry.create({ subdomain: 'acme', owner: alice });
      expect(created.ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme-two', owner: alice }), 'one is the limit').toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
    });

    it('a person nobody set a limit for may own the newcomer\'s; a limit set for a person is theirs', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      const bob = await signedPerson(registry, 'bob');
      const carol = await signedPerson(registry, 'carol');
      expect((await registry.create({ subdomain: 'acme', owner: alice, newcomerLimit: 1 })).ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme-two', owner: alice, newcomerLimit: 1 }), 'one is the newcomer\'s limit')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED', message: 'alice may own 1 project(s)' });
      await registry.setProjectLimit(bob, 0);
      expect(await registry.create({ subdomain: 'bobs', owner: bob, newcomerLimit: 3 }), 'a limit set for a person is theirs, none included')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED', message: 'bob may own 0 project(s)' });
      expect(await registry.create({ subdomain: 'carols', owner: carol, newcomerLimit: -2 }), 'never below none')
        .toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
    });

    it('a created project: provisioning, shared, its own folder of the shared bucket, owned by its creator', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      const { project } = result;
      expect(project).toMatchObject({ subdomain: 'acme', status: 'provisioning', mode: 'shared' });
      expect(project.storage).toEqual({ bucket: null, prefix: `projects/${project.id}/` });
      // Optional projection flags have the same meaning on both registry adapters.
      const projection = (record: IProjectRecord | null) => record && ({ ...record, ready: record.ready ?? true, retired: record.retired ?? false });
      expect(projection(await registry.bySubdomain('acme'))).toEqual(projection(project));
      expect(projection(await registry.byId(project.id))).toEqual(projection(project));
      expect(projection(project)).toMatchObject({ ready: true, retired: false });
      expect(await registry.members(project.id)).toEqual([{ user: { id: alice.id, via: 'github', login: 'alice' }, roleId: 'owner' }]);
      expect((await registry.listFor(alice)).map((m) => [m.project.id, m.grants])).toEqual([[project.id, [{ roleId: 'owner' }]]]);
    });

    it('a dedicated project keeps the storage it was given', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'legacy', owner: alice, mode: 'dedicated', status: 'active', storage: { bucket: 'own-bucket', prefix: '' } });
      expect(result).toMatchObject({ ok: true, project: { mode: 'dedicated', status: 'active', storage: { bucket: 'own-bucket', prefix: '' } } });
    });

    it('refuses a malformed or reserved subdomain', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 5);
      for (const subdomain of ['ab', 'Acme', '-acme', 'acme-', 'a--b', 'www', 'cdn', 'auth', 'with.dot', 'x'.repeat(33)]) {
        expect(await registry.create({ subdomain, owner: alice }), subdomain).toMatchObject({ ok: false, code: 'INVALID_SUBDOMAIN' });
      }
    });

    it('a taken subdomain fails whole: no project and no membership for the second owner', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      const bob = await signedPerson(registry, 'bob');
      await registry.setProjectLimit(alice, 1);
      await registry.setProjectLimit(bob, 1);
      expect((await registry.create({ subdomain: 'acme', owner: alice })).ok).toBe(true);
      expect(await registry.create({ subdomain: 'acme', owner: bob })).toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });
      expect(await registry.listFor(bob)).toEqual([]);
      expect((await registry.create({ subdomain: 'bobs', owner: bob })).ok, 'and bob\'s limit was not spent').toBe(true);
    });

    it('two creates racing within a limit of one: exactly one wins', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const results = await Promise.all([
        registry.create({ subdomain: 'first', owner: alice }),
        registry.create({ subdomain: 'second', owner: alice }),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await registry.listFor(alice)).toHaveLength(1);
    });

    it('lists a person\'s projects with the roles they hold there, newest first', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      const bob = await signedPerson(registry, 'bob');
      await registry.setProjectLimit(alice, 2);
      await registry.setProjectLimit(bob, 1);
      const a1 = await registry.create({ subdomain: 'alpha', owner: alice });
      const b1 = await registry.create({ subdomain: 'bravo', owner: bob });
      const a2 = await registry.create({ subdomain: 'charlie', owner: alice });
      if (!a1.ok || !b1.ok || !a2.ok) throw new Error('setup');
      await assignRole(registry, b1.project.id, alice);
      const listed = (await registry.listFor({ id: alice.id })).map((m) => [m.project.subdomain, m.grants[0].roleId]);
      expect(listed).toEqual([['charlie', 'owner'], ['bravo', 'editor'], ['alpha', 'owner']]);
    });

    it('assigns whole roles and keeps the last human owner', async () => {
      const registry = await make();
      const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
      const bob = await registry.signIn({ issuer: 'github', subject: '2', login: 'bob' });
      await registry.setProjectLimit(alice, 1);
      const made = await registry.create({ subdomain: 'acme', owner: alice });
      if (!made.ok) throw new Error(made.message);
      const id = made.project.id;
      await assignRole(registry, id, bob);
      await assignRole(registry, id, bob);
      expect((await registry.listFor(bob))[0].grants).toEqual([{ roleId: 'editor' }]);
      await assignRole(registry, id, bob, 'owner');
      expect(await roleChange(registry, id, alice, { do: 'revoke', roleId: 'owner', userId: alice.id })).toMatchObject({ ok: true });
      expect(await roleChange(registry, id, bob, { do: 'remove-member', userId: bob.id })).toEqual({ ok: false, code: 'LAST_OWNER' });
      await assignRole(registry, id, alice, 'owner');
      expect(await roleChange(registry, id, alice, { do: 'remove-member', userId: bob.id })).toMatchObject({ ok: true });
      expect(await registry.listFor(bob)).toEqual([]);
      expect(await roleChange(registry, 'absent', alice, { do: 'assign', roleId: 'editor', userId: bob.id })).toEqual({ ok: false, code: 'NO_PROJECT' });
      expect(await roleChange(registry, id, alice, { do: 'assign', roleId: 'editor', userId: 'unknown' })).toEqual({ ok: false, code: 'NO_PERSON' });
    });

    it('stores explicit role definitions per project and blocks deletion while the role is used', async () => {
      const registry = await make();
      const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
      const bob = await registry.signIn({ issuer: 'github', subject: '2', login: 'bob' });
      await registry.setProjectLimit(alice, 2);
      const made = await registry.create({ subdomain: 'acme', owner: alice });
      const other = await registry.create({ subdomain: 'other', owner: alice });
      if (!made.ok || !other.ok) throw new Error('setup');
      const id = made.project.id;
      const role = { projectId: id, id: 'publisher', title: 'Publisher', allowances: [{ permission: 'content.publish', scopeId: 'common' }], includes: [] };
      expect(await roleChange(registry, id, alice, { do: 'define', role })).toMatchObject({ ok: true });
      expect((await registry.roles(id)).find((one) => one.id === role.id)).toEqual(role);
      expect((await registry.roles(other.project.id)).some((one) => one.id === role.id)).toBe(false);
      await assignRole(registry, id, bob, role.id);
      expect(await roleChange(registry, id, alice, { do: 'delete', roleId: role.id })).toMatchObject({ ok: false, code: 'ROLE_IN_USE' });
      await roleChange(registry, id, alice, { do: 'revoke', roleId: role.id, userId: bob.id });
      expect(await roleChange(registry, id, alice, { do: 'delete', roleId: role.id })).toMatchObject({ ok: true });
      expect(await registry.remove(id)).toBe(true);
      expect(await registry.roles(id)).toEqual([]);
    });

    it('status changes; an unknown project says so', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect(await registry.setStatus(result.project.id, 'active')).toBe(true);
      expect((await registry.bySubdomain('acme'))?.status).toBe('active');
      expect((await registry.listFor(alice)).map((m) => m.project.id)).toEqual([result.project.id]);
      expect(await registry.setStatus(result.project.id, 'deleting')).toBe(true);
      expect(await registry.listFor(alice)).toEqual([]);
      expect(await registry.setStatus('no-such-project', 'active')).toBe(false);
      expect(await registry.bySubdomain('nothing-here')).toBeNull();
    });

    it('a removed project leaves with its memberships: its address free again, its owner\'s count one less', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      const bob = await signedPerson(registry, 'bob');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      await assignRole(registry, result.project.id, bob);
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
      const alice = await signedPerson(registry, 'Alice');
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

    it('a project disconnects distributions by namespace; none at first, an empty list connects them all', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect((await registry.bySubdomain('acme'))?.disabledDistributions ?? [], 'every one connected at first').toEqual([]);
      expect(await registry.setDisabledDistributions(result.project.id, ['@mosetta/i18n-kit', '@mosetta/blog-kit', '@mosetta/i18n-kit'])).toBe(true);
      expect((await registry.byId(result.project.id))?.disabledDistributions, 'each once, in order').toEqual(['@mosetta/blog-kit', '@mosetta/i18n-kit']);
      expect(await registry.setDisabledDistributions(result.project.id, ['Not A Namespace']), 'not a namespace').toBe(false);
      expect((await registry.byId(result.project.id))?.disabledDistributions).toEqual(['@mosetta/blog-kit', '@mosetta/i18n-kit']);
      expect(await registry.setDisabledDistributions(result.project.id, [])).toBe(true);
      expect((await registry.byId(result.project.id))?.disabledDistributions ?? []).toEqual([]);
      expect(await registry.setDisabledDistributions('no-such-project', [])).toBe(false);
    });

    it('a project retires legacy palette versions (pkg@ver) normalized, deduplicated, and sorted', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 1);
      const result = await registry.create({ subdomain: 'acme', owner: alice });
      if (!result.ok) throw new Error(result.message);
      expect((await registry.bySubdomain('acme'))?.retiredPaletteVersions ?? []).toEqual([]);
      expect(await registry.setRetiredPaletteVersions(result.project.id, ['@mosetta/blog-kit@0.0.12', 'acme@0.0.1', '@mosetta/blog-kit@0.0.12'])).toBe(true);
      expect((await registry.byId(result.project.id))?.retiredPaletteVersions).toEqual(['@mosetta/blog-kit@0.0.12', 'acme@0.0.1']);
      expect(await registry.setRetiredPaletteVersions(result.project.id, ['Not A Package@0.0.1'])).toBe(false);
      expect(await registry.setRetiredPaletteVersions(result.project.id, ['@mosetta/blog-kit@live'])).toBe(false);
      expect((await registry.byId(result.project.id))?.retiredPaletteVersions).toEqual(['@mosetta/blog-kit@0.0.12', 'acme@0.0.1']);
      expect(await registry.setRetiredPaletteVersions(result.project.id, [])).toBe(true);
      expect((await registry.byId(result.project.id))?.retiredPaletteVersions ?? []).toEqual([]);
      expect(await registry.setRetiredPaletteVersions('no-such-project', [])).toBe(false);
    });

    it('a project\'s own tile palette: its namespace as the brand, made once, attached to its site, gone with the project', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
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
      const alice = await signedPerson(registry, 'Alice');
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

    it('another active site\'s palette attached as trusted same-instance code populates paletteOwners with servedPalettes empty', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      await registry.setProjectLimit(alice, 3);
      const shop = await registry.create({ subdomain: 'shop', owner: alice, status: 'active' });
      const experiments = await registry.create({ subdomain: 'experiments', owner: alice, status: 'active' });
      const draftOwner = await registry.create({ subdomain: 'inactive-kit', owner: alice, status: 'provisioning' });
      if (!shop.ok || !experiments.ok || !draftOwner.ok) throw new Error('not created');
      await registry.ensurePalette(experiments.project.id, '@mosetta/experiments', undefined, { allowPlatformReserved: true });
      await registry.ensurePalette(draftOwner.project.id, '@mosetta/forge', undefined, { allowPlatformReserved: true });

      expect(await registry.attachPalette(shop.project.id, '@mosetta/experiments', 'wrong-owner')).toBe(false);
      expect(await registry.attachPalette(shop.project.id, '@mosetta/forge', 'inactive-kit'), 'inactive owner is rejected').toBe(false);
      expect(await registry.attachPalette(experiments.project.id, '@mosetta/experiments', 'experiments'), 'cannot self-attach').toBe(false);
      expect(await registry.attachPalette(shop.project.id, '@mosetta/experiments', 'experiments')).toBe(true);
      expect(await registry.attachPalette(shop.project.id, '@mosetta/experiments', 'experiments'), 'duplicate attach is a no-op').toBe(false);
      expect(await registry.byId(shop.project.id)).toMatchObject({
        palettes: ['@mosetta/experiments'],
        servedPalettes: [],
        paletteOwners: { '@mosetta/experiments': 'experiments' },
      });
    });

    it('a limit is never negative or fractional', async () => {
      const registry = await make();
      const alice = await signedPerson(registry, 'Alice');
      expect((await registry.setProjectLimit(alice, -3))?.projectLimit).toBe(0);
      expect((await registry.setProjectLimit(alice, 2.7))?.projectLimit).toBe(2);
      expect(await registry.setProjectLimit({ id: 'u_nobody' }, 2), 'nobody to set it for').toBeNull();
    });
  });
}
