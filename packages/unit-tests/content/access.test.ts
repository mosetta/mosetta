import { describe, expect, it } from 'vitest';
import { AccessPolicy, RolePolicy } from '../../server-action/src/access/access';
import { PermissionCatalogue, SITE_PERMISSIONS } from '../../content/src/access';

describe('initial stored project roles', () => {
  it('grants Owner every current and future operation in its own project', () => {
    const roles = new PermissionCatalogue().initialRoles('project');
    const owner = { may: new RolePolicy('project', roles, ['common', 'blog'], SITE_PERMISSIONS).expand([{ roleId: 'owner' }]) };
    const access = new AccessPolicy('project', ['common', 'blog']);
    expect(SITE_PERMISSIONS.every((one) => access.can(owner, one.name, one.target === 'project' ? '*' : 'blog'))).toBe(true);
    expect(access.can(owner, 'future.operation', 'blog')).toBe(true);
    expect(new AccessPolicy('another', ['common']).can(owner, 'content.read', 'common')).toBe(false);
  });

  it('gives Editor four explicit Common capabilities and no code, deletion or management', () => {
    const roles = new PermissionCatalogue().initialRoles('project');
    const editor = { may: new RolePolicy('project', roles, ['common', 'blog'], SITE_PERMISSIONS).expand([{ roleId: 'editor' }]) };
    const access = new AccessPolicy('project', ['common', 'blog']);
    expect(SITE_PERMISSIONS.filter((one) => access.can(editor, one.name, one.target === 'project' ? '*' : 'common')).map((one) => one.name))
      .toEqual(['content.read', 'content.edit', 'content.publish', 'assistant.use']);
    expect(access.can(editor, 'content.edit', 'blog')).toBe(false);
    expect(access.can(editor, 'content.delete', 'common')).toBe(false);
  });
});
