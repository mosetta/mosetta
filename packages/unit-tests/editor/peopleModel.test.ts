// The People card's words (workbenchHome/peopleModel): the host's answer read as the list, a role
// held and a role's holdings said in a line, and what the card asks the host to do.
import { describe, expect, it } from 'vitest';
import { grantOf, heldRoleLabel, placeTyped, roleSummary, sitePeopleOf } from '../../editor/tiles/workbenchHome/peopleModel';

describe('the site\'s people, as the card reads and asks them', () => {
  it('the host\'s answer is read as the list; anything else is none', () => {
    const list = sitePeopleOf({
      people: [{ id: 'u_ann', via: 'github', login: 'ann', grants: [{ role: 'owner' }, { role: 'editor', where: 'pages/blog/*' }, { role: 7 }] }, { login: 'no id' }],
      roles: [{ name: 'owner', permissions: ['*'], includes: [], builtIn: true }, { name: 'odd', permissions: 'all' }],
      permissions: [{ name: 'content.edit', title: 'Edit content', about: 'drafts' }, { name: 'x' }],
      manage: true,
    });
    expect(list).toEqual({
      people: [{ id: 'u_ann', via: 'github', login: 'ann', grants: [{ role: 'owner' }, { role: 'editor', where: 'pages/blog/*' }] }],
      roles: [{ name: 'owner', permissions: ['*'], includes: [], builtIn: true }],
      permissions: [{ name: 'content.edit', title: 'Edit content', about: 'drafts' }],
      manage: true,
    });
    expect(sitePeopleOf({ error: { code: 'FORBIDDEN' } })).toBeNull();
    expect(sitePeopleOf(null)).toBeNull();
    expect(sitePeopleOf({ people: [], roles: [] })).toMatchObject({ manage: false, permissions: [] });
  });

  it('a role held and what a role holds are said in a line', () => {
    expect(heldRoleLabel({ role: 'editor' })).toBe('editor');
    expect(heldRoleLabel({ role: 'editor', where: 'pages/blog/*' })).toBe('editor · pages/blog/*');
    expect(roleSummary({ name: 'owner', permissions: ['*'], includes: [], builtIn: true })).toBe('everything');
    expect(roleSummary({ name: 'blog-editor', permissions: ['assistant.use'], includes: ['editor', 'publisher'], builtIn: false })).toBe('all of editor, all of publisher, assistant.use');
    expect(roleSummary({ name: 'empty', permissions: [], includes: [], builtIn: false })).toBe('nothing yet');
  });

  it('a role is asked for somebody by their login at the asker\'s sign-in, for the whole site or the part typed', () => {
    expect(grantOf(' @Dan ', 'github', 'editor', '')).toEqual({ do: 'grant', person: { via: 'github', login: 'Dan' }, role: 'editor' });
    expect(grantOf('dan', 'github', 'publisher', ' /pages/blog/* ')).toEqual({ do: 'grant', person: { via: 'github', login: 'dan' }, role: 'publisher', where: 'pages/blog/*' });
    expect(grantOf('', 'github', 'editor', ''), 'nobody named').toBeNull();
    expect(grantOf('dan', 'github', '', '')).toBeNull();
    expect(placeTyped('*')).toBeUndefined();
    expect(placeTyped('pages/home/')).toBe('pages/home');
  });
});
