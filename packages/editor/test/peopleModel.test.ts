import { describe, expect, it } from 'vitest';
import { SitePeopleModel } from '../tiles/workbenchHome/peopleModel';
import { capabilityLabelOf } from '../tiles/workbenchHome/roleEditorParts';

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

  it('resolves legacy unscoped assistant.use and installed palette operations cleanly', () => {
    const withAssistant = SitePeopleModel.parse({
      ...body,
      permissions: [
        ...body.permissions,
        { name: '@mosetta/assistant.use', title: 'Use assistants', about: 'Ask assistants to help', target: 'resource' },
        { name: '@acme/shop.refund', title: 'Refund orders', about: 'Issue refunds', target: 'resource' },
      ],
    })!;

    expect(SitePeopleModel.resolveOperation('assistant.use', withAssistant.permissions)?.name).toBe('@mosetta/assistant.use');
    expect(SitePeopleModel.resolveOperation('@mosetta/assistant.use', withAssistant.permissions)?.title).toBe('Use assistants');
    expect(SitePeopleModel.resolveOperation('shop.refund', withAssistant.permissions)?.name).toBe('@acme/shop.refund');
    expect(capabilityLabelOf(withAssistant, { permission: 'assistant.use', scopeId: 'common' })).toBe('Use assistants\u00A0·\u00A0Common');
    expect(SitePeopleModel.normalizeAllowances(
      [{ permission: 'assistant.use', scopeId: 'common' }, { permission: '@mosetta/assistant.use', scopeId: 'common' }],
      withAssistant.permissions,
    )).toEqual([{ permission: '@mosetta/assistant.use', scopeId: 'common' }]);
  });
});
