// The preview token names what the canvas previews off the page's real path: a page's draft or
// revision, or — behind `prefab.` — a prefab's, which renders as a page whose root is its own.
// What is pinned: both forms of both kinds read back, each names its document in the content
// store, and nothing else reads as a token.
import { describe, expect, it } from 'vitest';
import {
  buildPreviewToken,
  buildRevisionPreviewToken,
  parsePreviewToken,
  previewDocPath,
  previewTargetLabel,
} from '../../server/src/previewToken';

describe('preview tokens', () => {
  it('a page\'s draft and revision', () => {
    const draft = parsePreviewToken(buildPreviewToken('home', 'd00dfeed-5678'));
    expect(draft).toEqual({ kind: 'pages', page: 'home', draftId: 'd00dfeed-5678' });
    expect(previewDocPath(draft!)).toBe('pages/home/drafts/d00dfeed-5678.json');
    const rev = parsePreviewToken(buildRevisionPreviewToken('home', 3));
    expect(rev).toEqual({ kind: 'pages', page: 'home', rev: 3 });
    expect(previewDocPath(rev!)).toBe('pages/home/versions/3.json');
  });

  it('a prefab\'s draft and revision, behind `prefab.`', () => {
    expect(buildPreviewToken('blogFrame', 'f00dbabe-1234', 'prefabs')).toBe('prefab.blogFrame.f00dbabe-1234');
    const draft = parsePreviewToken('prefab.blogFrame.f00dbabe-1234');
    expect(draft).toEqual({ kind: 'prefabs', page: 'blogFrame', draftId: 'f00dbabe-1234' });
    expect(previewDocPath(draft!)).toBe('prefabs/blogFrame/drafts/f00dbabe-1234.json');
    const rev = parsePreviewToken(buildRevisionPreviewToken('blogFrame', 2, 'prefabs'));
    expect(previewDocPath(rev!)).toBe('prefabs/blogFrame/versions/2.json');
    expect(previewTargetLabel(rev!)).toBe('prefab blogFrame/r2');
  });

  it('a page named `prefab` is still a page; anything else is no token', () => {
    expect(parsePreviewToken('prefab.d00dfeed-5678')).toEqual({ kind: 'pages', page: 'prefab', draftId: 'd00dfeed-5678' });
    for (const bad of ['', 'home', 'prefab.', 'prefab.Blog.d00dfeed-5678', 'home.r0', 'prefab.a.b.c', '../pages.x123456']) {
      expect(parsePreviewToken(bad), bad).toBeNull();
    }
  });
});
