import { describe, expect, it } from 'vitest';
import { heldRoleLabel, roleSummary, sitePeopleOf } from '../../editor/tiles/workbenchHome/peopleModel';

const body = {
  projectId: 'project', revision: 3,
  people: [{ id: 'alice', via: 'oidc', login: 'Alice', grants: [{ roleId: 'owner' }] }],
  roles: [{ projectId: 'project', id: 'owner', title: 'Owner', allowances: [{ permission: '*', scopeId: '*' }], includes: [], protected: true }],
  scopes: [{ id: 'common', title: 'Common' }, { id: 'blog', title: 'Blog' }],
  permissions: [{ name: 'content.read', title: 'Read', about: 'Read content', target: 'resource' }],
  manage: true, assign: true,
};

describe('People wire model', () => {
  it('requires the new revisioned whole-role contract', () => {
    expect(sitePeopleOf(body)).toEqual(body);
    expect(sitePeopleOf({ people: [], roles: [] })).toBeNull();
    expect(sitePeopleOf({ error: { code: 'FORBIDDEN' } })).toBeNull();
    expect(sitePeopleOf({ ...body, people: [{ ...body.people[0], grants: [{ roleId: 'owner', where: 'pages/*' }] }] })).toBeNull();
    expect(sitePeopleOf({ ...body, roles: [{ ...body.roles[0], projectId: 'foreign' }] })).toBeNull();
  });

  it('shows stable references using the current role, operation and scope titles', () => {
    const list = sitePeopleOf(body)!;
    expect(heldRoleLabel({ roleId: 'owner' }, list.roles)).toBe('Owner');
    expect(heldRoleLabel({ roleId: 'absent' }, list.roles)).toBe('absent');
    expect(roleSummary(list.roles[0], list.scopes, list.roles, list.permissions)).toBe('Full access to the project and all of its scopes.');
    expect(roleSummary({ projectId: 'project', id: 'reviewer', title: 'Reviewer', includes: ['owner'], allowances: [{ permission: 'content.read', scopeId: 'blog' }], protected: false }, list.scopes, list.roles, list.permissions))
      .toBe('Includes Owner, Read · Blog');
  });
});
