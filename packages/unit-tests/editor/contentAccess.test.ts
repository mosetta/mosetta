// What the editor's content actions ask of a caller (contentBase): the permission to edit — to
// publish, for what changes the site as visitors see it — on the page or prefab the input names.
import { describe, expect, it } from 'vitest';
import { can } from '../../server-action/src/access/access';
import { CONTENT_EDIT, CONTENT_PUBLISH, placeOfInput } from '../../editor/tiles/content/contentBase';

describe('the part of the site a content action is about', () => {
  it('a page or a prefab by its name; none for what is about the site as a whole', () => {
    expect(placeOfInput({ name: 'home' })).toBe('pages/home');
    expect(placeOfInput({ name: 'home', kind: 'pages', draftId: 'd1' })).toBe('pages/home');
    expect(placeOfInput({ name: 'footer', kind: 'prefabs' })).toBe('prefabs/footer');
    expect(placeOfInput({ kind: 'pages' }), 'a list').toBeUndefined();
    expect(placeOfInput({})).toBeUndefined();
    expect(placeOfInput(null)).toBeUndefined();
  });

  it('a person given a role for one page works on that page — and sees that they may somewhere', () => {
    const author = { may: [{ permission: 'content.edit', where: 'pages/blogPost' }] };
    expect(can(author, CONTENT_EDIT, placeOfInput({ name: 'blogPost' }))).toBe(true);
    expect(can(author, CONTENT_EDIT, placeOfInput({ name: 'home' }))).toBe(false);
    expect(can(author, CONTENT_PUBLISH, placeOfInput({ name: 'blogPost' })), 'editing is not publishing').toBe(false);
    expect(can(author, CONTENT_EDIT, placeOfInput({})), 'the lists are theirs to read').toBe(true);
  });
});
