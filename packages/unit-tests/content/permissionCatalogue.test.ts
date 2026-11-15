import { describe, expect, it } from 'vitest';
import { PermissionCatalogue, PermissionCatalogueError, SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { AccessPolicy, RolePolicy } from '../../server-action/src/access/policy';

describe('project permission catalogue', () => {
  const review = { name: 'reviews.approve', target: 'resource' as const, title: 'Approve', about: 'Approve a reviewed document' };

  it('combines declared palette operations with the platform catalogue', () => {
    const catalogue = new PermissionCatalogue([{ brand: 'reviews', permissions: [review] }]);
    expect(catalogue.entries()).toHaveLength(SITE_PERMISSIONS.length + 1);
    expect(catalogue.get('reviews.approve')).toEqual(review);
    expect(catalogue.get('reviews.unknown')).toBeNull();
    expect(catalogue.get('members.manage'), 'role assignment and definition are distinct').toBeNull();
  });

  it('rejects namespace impersonation and collisions rather than replacing platform permissions', () => {
    expect(() => new PermissionCatalogue([{ brand: 'reviews', permissions: [{ ...review, name: 'content.edit' }] }])).toThrow(PermissionCatalogueError);
    expect(() => new PermissionCatalogue([{ brand: 'content', permissions: [{ ...review, name: 'content.edit' }] }])).toThrow(/already declared/);
    expect(() => new PermissionCatalogue([{ brand: 'reviews', permissions: [review, review] }])).toThrow(/already declared/);
  });

  it('rejects wildcard operations and missing author-facing descriptions', () => {
    expect(() => new PermissionCatalogue([{ brand: 'reviews', permissions: [{ ...review, name: 'reviews.*' }] }])).toThrow(PermissionCatalogueError);
    expect(() => new PermissionCatalogue([{ brand: 'reviews', permissions: [{ ...review, about: ' ' }] }])).toThrow(PermissionCatalogueError);
  });

  it('keeps the initial Editor to explicit content operations in Common', () => {
    const catalogue = new PermissionCatalogue();
    const definitions = catalogue.initialRoles('project-a');
    const roles = new RolePolicy('project-a', definitions, ['common', 'blog'], catalogue.entries());
    expect(roles.issues()).toEqual([]);
    const policy = new AccessPolicy('project-a', ['common', 'blog']);
    const editor = { may: roles.expand([{ roleId: 'editor' }]) };
    expect(policy.can(editor, 'content.read', 'common')).toBe(true);
    expect(policy.can(editor, 'content.publish', 'common')).toBe(true);
    expect(policy.can(editor, 'content.delete', 'common')).toBe(false);
    expect(policy.can(editor, 'content.read', 'blog')).toBe(false);
    expect(policy.can(editor, 'code.edit', '*')).toBe(false);
    expect(policy.can(editor, 'roles.assign', 'common')).toBe(false);
    expect(policy.can(editor, 'secrets.manage', '*')).toBe(false);
    const owner = { may: roles.expand([{ roleId: 'owner' }]) };
    expect(catalogue.entries().every((p) => policy.can(owner, p.name, p.target === 'project' ? '*' : 'blog'))).toBe(true);
  });

  it('does not let a mutated catalogue or role copy change another project', () => {
    const catalogue = new PermissionCatalogue();
    const entries = catalogue.entries();
    entries.splice(0);
    expect(catalogue.entries()).toHaveLength(SITE_PERMISSIONS.length);
    const first = catalogue.initialRoles('project-a');
    (first[1].allowances as unknown[]).push({ permission: 'content.delete', scopeId: '*' });
    const second = catalogue.initialRoles('project-b');
    expect(second[1].projectId).toBe('project-b');
    expect(second[1].allowances).toHaveLength(4);
  });
});
