// The permissions of a site and the roles every site has (@mosetta/content/access).
import { describe, expect, it } from 'vitest';
import { allowancesFor, can, PERMISSION_RE } from '../../server-action/src/access/access';
import { BUILT_IN_ROLES, EDITOR_ROLE, isBuiltInRole, OWNER_ROLE, PERMISSIONS, rolesOfSite } from '../../content/src/access';

describe('a site\'s permissions and its built-in roles', () => {
  it('every permission is well named, once, and says what it lets people do', () => {
    expect(PERMISSIONS.every((p) => PERMISSION_RE.test(p.name) && p.title && p.about)).toBe(true);
    expect(new Set(PERMISSIONS.map((p) => p.name)).size).toBe(PERMISSIONS.length);
  });

  it('an owner may everything; an editor works on content and code and manages nothing of the site', () => {
    const owner = { may: allowancesFor([{ role: OWNER_ROLE }], BUILT_IN_ROLES) };
    const editor = { may: allowancesFor([{ role: EDITOR_ROLE }], BUILT_IN_ROLES) };
    expect(PERMISSIONS.every((p) => can(owner, p.name))).toBe(true);
    expect(PERMISSIONS.filter((p) => can(editor, p.name)).map((p) => p.name)).toEqual(['content.edit', 'content.publish', 'code.edit', 'code.release', 'assistant.use']);
  });

  it('a site\'s own roles stand beside the built-in ones and may include them — never in their place', () => {
    const roles = rolesOfSite([
      { name: 'blog-editor', permissions: [], includes: [EDITOR_ROLE] },
      { name: OWNER_ROLE, permissions: [] },
    ]);
    expect(roles.map((r) => r.name)).toEqual([OWNER_ROLE, EDITOR_ROLE, 'blog-editor']);
    expect(can({ may: allowancesFor([{ role: OWNER_ROLE }], roles) }, 'site.remove'), 'the owner is still the owner').toBe(true);
    expect(can({ may: allowancesFor([{ role: 'blog-editor', where: 'pages/blog/*' }], roles) }, 'content.publish', 'pages/blog/x')).toBe(true);
    expect(isBuiltInRole('editor')).toBe(true);
    expect(isBuiltInRole('blog-editor')).toBe(false);
  });
});
