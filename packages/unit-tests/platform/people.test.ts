import { describe, expect, it } from 'vitest';
import { AccessPolicy } from '../../server-action/src/access/access';
import { PermissionCatalogue } from '../../content/src/permissionCatalogue';
import { isMember, mayHere, mayOf, maySomewhere, namedPeople } from '../../host-platform/src/host';
import { peopleOf } from './peopleFixture';
import { mayOn, mayThere } from '../../host-platform/src/platform';
import { assignRole, roleChange, verifiedRegistry } from '../tenancy/roleSetup';

const person = (login: string) => ({ id: `u_${login}`, via: 'github', login });
const [ann, bob, cat, dan] = ['ann', 'bob', 'cat', 'dan'].map(person);

describe('a host reads project-bound capabilities', () => {
  const projectId = 'project';
  const roles = [...new PermissionCatalogue().initialRoles(projectId), {
    projectId, id: 'blog-editor', title: 'Blog Editor', includes: [], allowances: ['content.read', 'content.edit', 'content.publish'].map((permission) => ({ permission, scopeId: 'blog' })),
  }];
  const context = { projectId, scopeIds: ['common', 'blog'], people: peopleOf({
    projectId, revision: 1, roles, scopeIds: ['common', 'blog'], humanIds: [ann.id, bob.id, cat.id, dan.id], invitations: [],
    members: [{ userId: ann.id, roleId: 'owner' }, { userId: bob.id, roleId: 'editor' }, { userId: cat.id, roleId: 'blog-editor' }, { userId: dan.id, roleId: 'undefined-role' }],
  }) };

  it('uses explicit scopes and independent UI discovery without a role-name shortcut', () => {
    expect(mayOf(context, ann.id)).toEqual([{ projectId, permission: '*', scopeId: '*' }]);
    expect(mayHere(context, bob.id, 'content.publish', 'common')).toBe(true);
    expect(mayHere(context, bob.id, 'content.publish', 'blog')).toBe(false);
    expect(mayHere(context, bob.id, 'code.edit')).toBe(false);
    expect(mayHere(context, cat.id, 'content.edit', 'blog')).toBe(true);
    expect(mayHere(context, cat.id, 'content.edit', 'common')).toBe(false);
    expect(maySomewhere(context, cat.id, 'content.edit')).toBe(true);
    expect(mayHere(context, cat.id, 'secrets.manage')).toBe(false);
  });

  it('grants nothing to an unknown person or an unknown assignment', () => {
    expect(isMember(context, ann.id)).toBe(true);
    expect(isMember(context, dan.id)).toBe(false);
    expect(mayOf(context, 'stranger')).toEqual([]);
  });

  it('binds a standalone host owner to the configured project', () => {
    const configured = { people: namedPeople(['octocat'], 'standalone'), projectId: 'standalone' };
    expect(mayHere(configured, 'octocat', 'site.remove')).toBe(true);
    expect(mayHere({ ...configured, projectId: 'victim' }, 'octocat', 'site.remove')).toBe(false);
    expect(isMember(configured, 'Octocat')).toBe(false);
  });

  it('uses stored custom definitions and the actual project for platform operations', async () => {
    const registry = await verifiedRegistry(['ann', 'bob', 'cat']);
    await registry.setProjectLimit(ann, 1);
    const made = await registry.create({ subdomain: 'acme', owner: ann });
    if (!made.ok) throw new Error(made.message);
    const id = made.project.id;
    await roleChange(registry, id, ann, { do: 'define', role: { projectId: id, id: 'palette-keeper', title: 'Palette Keeper', allowances: [{ permission: 'palettes.manage', scopeId: '*' }], includes: ['editor'] } });
    await assignRole(registry, id, bob);
    await assignRole(registry, id, cat, 'palette-keeper');
    expect(await mayThere(registry, id, ann, 'site.remove')).toBe(true);
    expect(await mayThere(registry, id, bob, 'palettes.manage')).toBe(false);
    expect(await mayThere(registry, id, cat, 'palettes.manage')).toBe(true);
    expect(await mayThere(registry, id, cat, 'site.remove')).toBe(false);
    const may = await mayOn(registry, id, [{ roleId: 'palette-keeper' }]);
    expect(new AccessPolicy(id, ['common']).can({ may }, 'content.edit', 'common')).toBe(true);
    expect(new AccessPolicy('another', ['common']).can({ may }, 'content.edit', 'common')).toBe(false);
  });
});
