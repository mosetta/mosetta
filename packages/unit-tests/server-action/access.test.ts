// What a caller may do (@mosetta/server-action/access): the host says it as allowances — a
// permission or a pattern of them, for the whole site or a part of it — and an action asks `can`.
// People are given roles; a role is a set of permissions and may include other roles.
import { describe, expect, it } from 'vitest';
import { allowancesFor, allowancesOf, can, mayAnything, permissionMatches, permissionsOf, placeMatches } from '../../server-action/src/access/access';
import type { IRole } from '../../server-action/src/access/access';
import type { ICaller } from '../../server-action/src/core/core';

describe('what a caller may do', () => {
  it('a permission is named by itself, by everything under its first words, or by anything', () => {
    expect(permissionMatches('content.publish', 'content.publish')).toBe(true);
    expect(permissionMatches('content.*', 'content.publish')).toBe(true);
    expect(permissionMatches('*', 'members.manage')).toBe(true);
    expect(permissionMatches('content.*', 'contents.publish'), 'a word, not its beginning').toBe(false);
    expect(permissionMatches('content.edit', 'content.publish')).toBe(false);
    expect(permissionMatches('content.publish', 'content'), 'the narrower names no wider one').toBe(false);
  });

  it('a part of a site holds itself and what is under it; no part is the whole site', () => {
    expect(placeMatches(undefined, 'pages/home')).toBe(true);
    expect(placeMatches('pages/blog/*', 'pages/blog/first-post')).toBe(true);
    expect(placeMatches('pages/blog/*', 'pages/blog/2026/first-post'), 'any depth').toBe(true);
    expect(placeMatches('pages/blog/*', 'pages/blog'), 'the folder itself').toBe(true);
    expect(placeMatches('pages/blog/*', 'pages/blogroll'), 'a folder, not its beginning').toBe(false);
    expect(placeMatches('pages/home', 'pages/home')).toBe(true);
    expect(placeMatches('pages/home', 'pages/home/draft')).toBe(false);
  });

  it('`can` asks the host\'s word: with a place — there; without one — anywhere at all', () => {
    const author = { id: 'u_ann', may: [{ permission: 'content.edit' }, { permission: 'content.publish', where: 'pages/blog/*' }] };
    expect(can(author, 'content.edit', 'pages/home')).toBe(true);
    expect(can(author, 'content.publish', 'pages/blog/first-post')).toBe(true);
    expect(can(author, 'content.publish', 'pages/home'), 'not theirs to publish').toBe(false);
    expect(can(author, 'content.publish'), 'somewhere, they may: a screen offers the button').toBe(true);
    expect(can(author, 'members.manage')).toBe(false);
    const owner = { id: 'u_owner', may: [{ permission: '*' }] };
    expect(can(owner, 'members.manage', 'anything')).toBe(true);
    expect(mayAnything(author)).toBe(true);
  });

  it('nobody, a caller the host said nothing about, and words that are no allowances may nothing', () => {
    expect(can(null, 'content.edit')).toBe(false);
    const named: ICaller = { id: 'u_ann', roles: ['editor'] };
    expect(can(named, 'content.edit'), 'a role is no allowance').toBe(false);
    expect(mayAnything(named)).toBe(false);
    const odd = { may: ['content.edit', { permission: 'Content.Edit' }, { permission: 'content.edit', where: '../secrets' }, { permission: 'content.edit', where: 7 }, null, { permission: 'code.*' }] };
    expect(allowancesOf(odd)).toEqual([{ permission: 'code.*' }]);
    expect(allowancesOf({ may: 'everything' })).toEqual([]);
  });
});

describe('roles', () => {
  const roles: IRole[] = [
    { name: 'author', permissions: ['content.edit'] },
    { name: 'publisher', permissions: ['content.publish'] },
    { name: 'blog-editor', permissions: ['assistant.use'], includes: ['author', 'publisher'] },
    { name: 'ring-a', permissions: ['code.edit'], includes: ['ring-b'] },
    { name: 'ring-b', permissions: ['code.release'], includes: ['ring-a'] },
    { name: 'odd', permissions: ['Not A Permission', 'content.*'], includes: ['nobody-defined-this'] },
  ];

  it('a role holds its own permissions and those of every role it includes — a ring of roles is opened once', () => {
    expect(permissionsOf('author', roles)).toEqual(['content.edit']);
    expect(permissionsOf('blog-editor', roles).sort()).toEqual(['assistant.use', 'content.edit', 'content.publish']);
    expect(permissionsOf('ring-a', roles).sort()).toEqual(['code.edit', 'code.release']);
    expect(permissionsOf('odd', roles), 'what is no permission is not held; a role nobody defined holds nothing').toEqual(['content.*']);
    expect(permissionsOf('stranger', roles)).toEqual([]);
  });

  it('a person\'s grants become what the host vouches for: each role opened, within the part it was given for', () => {
    const may = allowancesFor([{ role: 'author' }, { role: 'blog-editor', where: 'pages/blog/*' }, { role: 'author' }], roles);
    expect(may).toEqual([
      { permission: 'content.edit' },
      { permission: 'assistant.use', where: 'pages/blog/*' },
      { permission: 'content.edit', where: 'pages/blog/*' },
      { permission: 'content.publish', where: 'pages/blog/*' },
    ]);
    const caller = { id: 'u_ann', may };
    expect(can(caller, 'content.publish', 'pages/blog/first-post')).toBe(true);
    expect(can(caller, 'content.publish', 'pages/home')).toBe(false);
    expect(allowancesFor([{ role: 'author', where: '../../etc' }], roles), 'a place nobody can read gives nothing').toEqual([]);
    expect(allowancesFor([{ role: 'stranger' }], roles)).toEqual([]);
  });
});
