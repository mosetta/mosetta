import { describe, expect, it } from 'vitest';
import { AccessPolicy, OPERATION_RE, ProjectAllowances, RolePolicy } from '../src/authorization/policy';
import type { IOperationDefinition, IProjectAllowance, IRoleDefinition } from '../src/authorization/policy';

const operations: IOperationDefinition[] = [
  { name: 'content.read', target: 'resource' },
  { name: 'content.edit', target: 'resource' },
  { name: 'content.publish', target: 'resource' },
  { name: 'content.delete', target: 'resource' },
  { name: 'secrets.manage', target: 'project' },
];
const policy = new AccessPolicy('project-a', ['common', 'blog']);
const allowance = (permission: string, scopeId = 'blog', projectId = 'project-a'): IProjectAllowance => ({ projectId, permission, scopeId });
const owner = { may: [allowance('*', '*')] };
const editor = { may: [allowance('content.read'), allowance('content.edit'), allowance('content.publish')] };

describe('project scope authorization', () => {
  it('checks the actual scope, and each operation independently', () => {
    expect(policy.can(editor, 'content.edit', 'blog')).toBe(true);
    expect(policy.can(editor, 'content.edit', 'common')).toBe(false);
    expect(policy.can(editor, 'content.delete', 'blog')).toBe(false);
    expect(policy.can({ may: [allowance('content.publish')] }, 'content.read', 'blog')).toBe(false);
  });

  it('distinguishes UI discovery from a project-wide allowance', () => {
    expect(policy.any(editor, 'content.edit')).toBe(true);
    expect(policy.can(editor, 'content.edit', '*')).toBe(false);
    expect(policy.any(editor, 'secrets.manage')).toBe(false);
  });

  it('binds allowances to the project even when scopes have the same ID', () => {
    const other = new AccessPolicy('project-b', ['common', 'blog']);
    expect(other.can(owner, 'secrets.manage', '*')).toBe(false);
    expect(other.can(editor, 'content.edit', 'blog')).toBe(false);
    expect(policy.can({ may: [allowance('content.edit', 'blog', 'project-b')] }, 'content.edit', 'blog')).toBe(false);
  });

  it('lets Owner use future known scopes, but does not turn unknown IDs into real scopes', () => {
    expect(policy.can(owner, 'content.edit', 'future')).toBe(false);
    expect(new AccessPolicy('project-a', ['common', 'blog', 'future']).can(owner, 'content.edit', 'future')).toBe(true);
    expect(policy.can(owner, 'secrets.manage', '*')).toBe(true);
    expect(policy.can(owner, 'content.*', 'blog')).toBe(false);
  });

  it('rejects legacy, hybrid, malformed and partial allowances instead of widening them', () => {
    const odd = { may: [
      { permission: '*' },
      { permission: 'content.edit', where: 'pages/blog/*' },
      { ...allowance('content.edit'), where: 'pages/blog/*' },
      { ...allowance('content.*') },
      { ...allowance('content.edit'), scopeId: '../common' },
      { ...allowance('content.edit'), projectId: '' },
      null,
      ['content.edit'],
      allowance('content.read'),
    ] };
    expect(ProjectAllowances.of(odd)).toEqual([allowance('content.read')]);
    expect(policy.can(odd, 'content.edit', 'blog')).toBe(false);
    expect(policy.can(null, 'content.edit', 'blog')).toBe(false);
    expect(policy.can({ may: 'all' }, 'content.edit', 'blog')).toBe(false);
  });

  it('checks complete coverage, including the universal scope and operation', () => {
    expect(policy.covers(owner, [allowance('content.edit'), allowance('secrets.manage', '*')])).toBe(true);
    expect(policy.covers(editor, [allowance('content.edit')])).toBe(true);
    expect(policy.covers(editor, [allowance('content.edit'), allowance('content.delete')])).toBe(false);
    expect(policy.covers(editor, [allowance('content.edit', '*')])).toBe(false);
    expect(policy.covers(editor, [allowance('*')])).toBe(false);
    expect(policy.covers(owner, [allowance('content.edit', 'blog', 'project-b')])).toBe(false);
  });
});

describe('fixed program ceilings', () => {
  it('intersects the narrower permission and scope in either operand', () => {
    const ceiling = [allowance('content.edit')];
    expect(policy.intersect(owner, ceiling)).toEqual(ceiling);
    expect(policy.intersect({ may: ceiling }, owner.may)).toEqual(ceiling);
    expect(policy.intersect(editor, ceiling)).toEqual(ceiling);
    expect(policy.intersect({ may: [allowance('content.edit', '*')] }, [allowance('*')])).toEqual(ceiling);
    expect(policy.intersect({ may: [allowance('content.publish')] }, ceiling)).toEqual([]);
    expect(policy.intersect({ may: [allowance('content.edit', 'common')] }, ceiling)).toEqual([]);
  });

  it('cannot gain another project, missing scope or missing permission from a ceiling', () => {
    expect(policy.intersect(owner, [allowance('content.edit', 'blog', 'project-b')])).toEqual([]);
    expect(policy.intersect(owner, [allowance('content.edit', 'missing')])).toEqual([]);
    expect(policy.intersect({ may: [] }, [allowance('content.edit')])).toEqual([]);
  });

  it('freezes Owner into known operations and scopes, retaining project operations as project-wide', () => {
    const ceiling = policy.snapshot(owner, operations);
    expect(ceiling).toHaveLength(9);
    expect(ceiling).toContainEqual(allowance('secrets.manage', '*'));
    expect(ceiling.every((held) => held.permission !== '*')).toBe(true);
    const future = new AccessPolicy('project-a', ['common', 'blog', 'new-scope']);
    expect(future.can({ may: future.intersect(owner, ceiling) }, 'content.edit', 'new-scope')).toBe(false);
    expect(future.can({ may: future.intersect(owner, ceiling) }, 'content.new-operation', 'blog')).toBe(false);
    expect(policy.can({ may: policy.intersect({ may: [allowance('content.read')] }, ceiling) }, 'content.edit', 'blog')).toBe(false);
  });

  it('takes a copy of the role template, so editing the template cannot mutate an issued ceiling', () => {
    const held = { may: [allowance('content.edit')] };
    const ceiling = policy.snapshot(held, operations);
    held.may.push(allowance('content.delete'));
    expect(policy.can({ may: policy.intersect(held, ceiling) }, 'content.delete', 'blog')).toBe(false);
  });
});

describe('whole-role definitions', () => {
  const roles: IRoleDefinition[] = [
    { projectId: 'project-a', id: 'reader', title: 'Reader', allowances: [{ permission: 'content.read', scopeId: 'blog' }], includes: [] },
    { projectId: 'project-a', id: 'writer', title: 'Writer', allowances: [{ permission: 'content.edit', scopeId: 'blog' }], includes: ['reader'] },
    { projectId: 'project-a', id: 'editor', title: 'Editor', allowances: [{ permission: 'content.publish', scopeId: 'blog' }], includes: ['reader', 'writer'] },
    { projectId: 'project-a', id: 'common-reader', title: 'Common reader', allowances: [{ permission: 'content.read', scopeId: 'common' }], includes: [] },
  ];

  it('expands nested roles and unions assignments without a scope on the assignment', () => {
    const graph = new RolePolicy('project-a', roles, ['common', 'blog'], operations);
    expect(graph.issues()).toEqual([]);
    const may = graph.expand([{ roleId: 'editor' }, { roleId: 'common-reader' }, { roleId: 'reader' }]);
    expect(may).toHaveLength(4);
    expect(policy.can({ may }, 'content.publish', 'blog')).toBe(true);
    expect(policy.can({ may }, 'content.read', 'common')).toBe(true);
    expect(policy.can({ may }, 'content.edit', 'common')).toBe(false);
  });

  it('keeps references stable when the display title changes', () => {
    const renamed = roles.map((role) => ({ ...role, title: `New ${role.title}` }));
    const before = new RolePolicy('project-a', roles, ['common', 'blog'], operations);
    const after = new RolePolicy('project-a', renamed, ['common', 'blog'], operations);
    expect(after.expand([{ roleId: 'editor' }])).toEqual(before.expand([{ roleId: 'editor' }]));
  });

  it('rejects cycles instead of granting the permissions encountered before the cycle', () => {
    const cycle = roles.map((role) => role.id === 'reader' ? { ...role, includes: ['editor'] } : role);
    const graph = new RolePolicy('project-a', cycle, ['common', 'blog'], operations);
    expect(graph.issues()).toContainEqual({ roleId: 'reader', code: 'role-cycle' });
    expect(graph.expand([{ roleId: 'editor' }])).toEqual([]);
  });

  it('rejects missing references, foreign definitions, duplicate IDs and project operations in resource scopes', () => {
    const invalid: IRoleDefinition[] = [
      ...roles,
      { ...roles[0], projectId: 'project-b' },
      { projectId: 'project-a', id: 'broken', title: 'Broken', includes: ['absent'], allowances: [
        { permission: 'content.edit', scopeId: 'missing' },
        { permission: 'unknown.operation', scopeId: 'blog' },
        { permission: 'secrets.manage', scopeId: 'blog' },
      ] },
    ];
    const graph = new RolePolicy('project-a', invalid, ['common', 'blog'], operations);
    expect(graph.issues().map((issue) => issue.code)).toEqual(expect.arrayContaining([
      'foreign-project', 'duplicate-role', 'unknown-role', 'unknown-scope', 'unknown-operation', 'wrong-target',
    ]));
    expect(graph.expand([{ roleId: 'editor' }])).toEqual([]);
  });

  it('does not turn a legacy scoped assignment into a whole-role assignment', () => {
    const graph = new RolePolicy('project-a', roles, ['common', 'blog'], operations);
    expect(graph.expand([{ roleId: 'editor', where: 'pages/blog/*' } as { roleId: string }])).toEqual([]);
    expect(graph.expand([{ roleId: 'missing' }])).toEqual([]);
  });

  it('keeps unrelated roles usable when a palette operation disappears, without leaking a broken role\'s includes', () => {
    const graph = new RolePolicy('project-a', [
      ...roles,
      { projectId: 'project-a', id: 'owner', title: 'Owner', allowances: [{ permission: '*', scopeId: '*' }], includes: [] },
      { projectId: 'project-a', id: 'former-reviewer', title: 'Former reviewer', allowances: [{ permission: 'removed.review', scopeId: 'blog' }], includes: ['editor'] },
      { projectId: 'project-a', id: 'review-manager', title: 'Review manager', allowances: [], includes: ['former-reviewer'] },
    ], ['common', 'blog'], operations);
    expect(graph.issues()).toContainEqual({ roleId: 'former-reviewer', code: 'unknown-operation', reference: 'removed.review' });
    expect(graph.expand([{ roleId: 'former-reviewer' }, { roleId: 'review-manager' }])).toEqual([]);
    expect(policy.can({ may: graph.expand([{ roleId: 'owner' }]) }, 'secrets.manage', '*')).toBe(true);
    expect(policy.can({ may: graph.expand([{ roleId: 'reader' }]) }, 'content.read', 'blog')).toBe(true);
  });

  it('matches dotted package segments in OPERATION_RE while rejecting invalid forms', () => {
    expect(OPERATION_RE.test('@acme/ui.1kit.edit')).toBe(true);
    expect(OPERATION_RE.test('foo.1bar.edit')).toBe(true);
    expect(OPERATION_RE.test('@acme/billing.orders.cancel')).toBe(true);
    expect(OPERATION_RE.test('pkg..edit')).toBe(false);
    expect(OPERATION_RE.test('pkg.123')).toBe(false);
    expect(OPERATION_RE.test('@Uppercase/pkg.op')).toBe(false);
  });
});
