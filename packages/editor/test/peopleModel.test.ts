import { describe, expect, it } from 'vitest';
import { SitePeopleModel } from '../tiles/workbenchHome/peopleModel';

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
    expect(SitePeopleModel.parse(body)).toEqual(body);
    expect(SitePeopleModel.parse({ people: [], roles: [] })).toBeNull();
    expect(SitePeopleModel.parse({ error: { code: 'FORBIDDEN' } })).toBeNull();
    expect(SitePeopleModel.parse({ ...body, people: [{ ...body.people[0], grants: [{ roleId: 'owner', where: 'pages/*' }] }] })).toBeNull();
    expect(SitePeopleModel.parse({ ...body, roles: [{ ...body.roles[0], projectId: 'foreign' }] })).toBeNull();
  });

  it('shows stable references using the current role, operation and scope titles', () => {
    const list = SitePeopleModel.parse(body)!;
    expect(SitePeopleModel.heldRoleLabel({ roleId: 'owner' }, list.roles)).toBe('Owner');
    expect(SitePeopleModel.heldRoleLabel({ roleId: 'absent' }, list.roles)).toBe('absent');
    expect(SitePeopleModel.roleSummary({ role: list.roles[0], scopes: list.scopes, roles: list.roles, permissions: list.permissions }))
      .toBe('Full access to the project and all of its scopes.');
    expect(SitePeopleModel.roleSummary({
      role: { projectId: 'project', id: 'reviewer', title: 'Reviewer', includes: ['owner'], allowances: [{ permission: 'content.read', scopeId: 'blog' }], protected: false },
      scopes: list.scopes,
      roles: list.roles,
      permissions: list.permissions,
    }))
      .toBe('Includes Owner, Read · Blog');
  });
});
