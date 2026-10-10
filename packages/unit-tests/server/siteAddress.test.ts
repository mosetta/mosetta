// A page's address as the site renders it and the edge keeps it: the ignored parameters off, the
// runner's own key parameter off, the rest sorted by name — stably, so repeated names keep their
// order. The platform's own parameters stay whatever a project lists.
import { describe, expect, it } from 'vitest';
import { DEFAULT_IGNORED_QUERY } from '../../content/src/queryPolicy';
import { normalizedSiteUrl } from '../../server/src/siteComposition';

const norm = (href: string, ignored: readonly string[] = DEFAULT_IGNORED_QUERY) => normalizedSiteUrl(new URL(href), ignored).toString();

describe('a site address', () => {
  it('drops the tags and sorts the rest: two links to one page are one address', () => {
    expect(norm('https://s.example/blog?utm_source=tg&b=2&a=1')).toBe('https://s.example/blog?a=1&b=2');
    expect(norm('https://s.example/blog?a=1&fbclid=x&b=2')).toBe('https://s.example/blog?a=1&b=2');
  });

  it('keeps repeated names in their order, and leaves no bare "?"', () => {
    expect(norm('https://s.example/?tag=y&a=1&tag=x')).toBe('https://s.example/?a=1&tag=y&tag=x');
    expect(norm('https://s.example/post?utm_medium=mail')).toBe('https://s.example/post');
  });

  it('never drops the platform\'s own parameters; always drops the runner\'s key parameter', () => {
    const greedy = ['previewToken', 'editorBridge', '__mosetta_doc', 'x*'];
    expect(norm('https://s.example/?previewToken=home.abcdef1&editorBridge=1&__mosetta_doc=1&xy=1', greedy))
      .toBe('https://s.example/?__mosetta_doc=1&editorBridge=1&previewToken=home.abcdef1');
    expect(norm('https://s.example/?__mosetta_rev=forged&a=1', [])).toBe('https://s.example/?a=1');
  });
});
