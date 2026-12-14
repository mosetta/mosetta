// The workbench's address: a path names the view, the version query names what the front tab
// shows, `open` carries every tab — and a mangled address degrades to Home or to fewer tabs,
// never to an error.
import { describe, expect, it } from 'vitest';
import { roleRoute } from '../tiles/content/roleRoutes';
import { WorkbenchAddress } from '../tiles/workbench/workbenchAddress';

const query = (search: string) => new URLSearchParams(search);

describe('workbench address', () => {
  it('keeps scope selection across lists and versions while document identity remains independent', () => {
    expect(WorkbenchAddress.scopeHref('/workbench/pages/blog?draft=d1#heading', 'blog')).toBe('/workbench/pages/blog?draft=d1&scope=blog#heading');
    expect(WorkbenchAddress.scopeHref('/workbench/prefabs?scope=blog', 'common')).toBe('/workbench/prefabs');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/scopes', '/workbench', query('scope=blog'))).toEqual({ view: 'scopes' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/scopes/new', '/workbench', query('scope=blog'))).toEqual({ view: 'scopes', scopeId: 'new' });
    expect(WorkbenchAddress.pathOfView('/edit', { view: 'scopes', scopeId: 'blog' }).pathname).toBe('/edit/scopes/blog');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home', '/workbench', query('scope=blog&rev=3'))).toEqual({ view: 'editor', kind: 'pages', page: 'home', revision: 3 });
  });
  it('the base is the pattern without its rest tail; without a pattern, the first segment', () => {
    expect(WorkbenchAddress.basePathOf('/workbench/{...rest}', '/workbench/pages')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf('/editor/{...tail}', '/')).toBe('/editor');
    expect(WorkbenchAddress.basePathOf('/workbench', '/x')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf('/workbench/analytics', '/workbench/analytics')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf('/workbench/analytics/events', '/workbench/analytics/events')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf('/workbench/analytics/metrics', '/workbench/analytics/metrics')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf('/admin/workbench/analytics/events', '/admin/workbench/analytics/events')).toBe('/admin/workbench');
    expect(WorkbenchAddress.basePathOf(null, '/workbench/pages/home')).toBe('/workbench');
    expect(WorkbenchAddress.basePathOf(null, '/')).toBe('/');
  });

  it('leaves exact pages to their owning palette and keeps catch-all fallbacks on Home', () => {
    const path = '/admin/workbench/quality/events';
    const { view, base } = WorkbenchAddress.shellLocation(path, path, query(''));
    expect(view).toEqual({ view: 'extension', path });
    expect(WorkbenchAddress.pathOfView(base, view).pathname).toBe(path);
    expect(WorkbenchAddress.shellLocation('/admin/workbench/{...rest}', path, query('')).view).toEqual({ view: 'home' });
  });

  it('the path names the view: home, a list, the editor with its page and version', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages', '/workbench', query(''))).toEqual({ view: 'list', kind: 'pages' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/prefabs', '/workbench', query(''))).toEqual({ view: 'list', kind: 'prefabs' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?draft=abc12345')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home', draftId: 'abc12345' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/prefabs/blogLayout', '/workbench', query('?rev=3')))
      .toEqual({ view: 'editor', kind: 'prefabs', page: 'blogLayout', revision: 3 });
    // the page alone: the version is still to be decided
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home', '/workbench', query('')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home' });
    // the draft wins over a revision named beside it; a bad revision is no revision
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?draft=d1&rev=2')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home', draftId: 'd1' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?rev=0')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home' });
  });

  it('the API: a list of cards, each item a page of its own; a palette from another site is added on a page too', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/api', '/workbench', query(''))).toEqual({ view: 'api' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/api/hooksStripe', '/workbench', query(''))).toEqual({ view: 'api', address: 'hooksStripe' });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'api', address: 'new' }).pathname).toBe('/workbench/api/new');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/palettes/new', '/workbench', query('?publisher=x'))).toEqual({ view: 'distributions', adding: true });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'distributions', adding: true }).pathname).toBe('/workbench/palettes/new');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/api/a/b', '/workbench', query('')), 'nothing deeper').toEqual({ view: 'home' });
  });

  it('routes Domains through a Workbench list route without a nested resource', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/domains', '/workbench', query('scope=blog'))).toEqual({ view: 'domains' });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'domains' }).pathname).toBe('/workbench/domains');
    expect(WorkbenchAddress.basePathOf('/admin/workbench/domains', '/admin/workbench/domains')).toBe('/admin/workbench');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/domains/other', '/workbench', query(''))).toEqual({ view: 'home' });
  });

  it('the assistant\'s room has an address of its own', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/assistant', '/workbench', query(''))).toEqual({ view: 'studio' });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'studio' }).pathname).toBe('/workbench/assistant');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/assistant/x', '/workbench', query('')), 'nothing under it').toEqual({ view: 'home' });
  });

  it('the distributions have an address of their own — the opened one rides the query', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/palettes', '/workbench', query('?palette=@mosetta/ui-kit-react'))).toEqual({ view: 'distributions' });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'distributions' })).toEqual({ pathname: '/workbench/palettes', version: {} });
    // a distribution is no document: a name after it is nothing known
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/palettes/@mosetta/ui-kit-react', '/workbench', query(''))).toEqual({ view: 'home' });
  });

  it('an address that names nothing known is Home', () => {
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/things', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/pages/home/extra', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(WorkbenchAddress.parseWorkbenchPath('/elsewhere', '/workbench', query(''))).toEqual({ view: 'home' });
  });

  it('a view becomes a path and its version query — round trip', () => {
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'home' })).toEqual({ pathname: '/workbench', version: {} });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'list', kind: 'prefabs' })).toEqual({ pathname: '/workbench/prefabs', version: {} });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'editor', kind: 'pages', page: 'home', draftId: 'd1' }))
      .toEqual({ pathname: '/workbench/pages/home', version: { draft: 'd1' } });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'editor', kind: 'prefabs', page: 'card', revision: 4 }))
      .toEqual({ pathname: '/workbench/prefabs/card', version: { rev: '4' } });
    expect(WorkbenchAddress.pathOfView('/', { view: 'list', kind: 'pages' }).pathname).toBe('/pages');
    for (const view of [
      { view: 'home' as const },
      { view: 'list' as const, kind: 'pages' as const },
      { view: 'editor' as const, kind: 'pages' as const, page: 'blogPost', draftId: 'x1' },
      { view: 'editor' as const, kind: 'prefabs' as const, page: 'frame', revision: 2 },
    ]) {
      const { pathname, version } = WorkbenchAddress.pathOfView('/workbench', view);
      expect(WorkbenchAddress.parseWorkbenchPath(pathname, '/workbench', new URLSearchParams(version))).toEqual(view);
    }
  });

  it('the open tabs ride one parameter, pages and prefabs, drafts and revisions', () => {
    const docs = [
      { kind: 'pages' as const, page: 'home', draftId: 'd1' },
      { kind: 'pages' as const, page: 'blog', revision: 3 },
      { kind: 'prefabs' as const, page: 'blogLayout', draftId: 'd2' },
    ];
    const value = WorkbenchAddress.serializeOpenDocs(docs);
    expect(value).toBe('home__d1~blog__r.3~prefab.blogLayout__d2');
    expect(WorkbenchAddress.parseOpenDocs(value)).toEqual(docs);
    // nothing open, or only tabs still deciding their version: the parameter leaves the address
    expect(WorkbenchAddress.serializeOpenDocs([])).toBeNull();
    expect(WorkbenchAddress.serializeOpenDocs([{ kind: 'pages', page: 'home' }])).toBeNull();
  });

  it('a mangled entry is dropped and the rest survive', () => {
    expect(WorkbenchAddress.parseOpenDocs('home__d1~broken~__d2~prefab.__d3~x__r.0~y__r.x~ok__r.7'))
      .toEqual([{ kind: 'pages', page: 'home', draftId: 'd1' }, { kind: 'pages', page: 'ok', revision: 7 }]);
    expect(WorkbenchAddress.parseOpenDocs(null)).toEqual([]);
    expect(WorkbenchAddress.parseOpenDocs('')).toEqual([]);
  });

  it('the editor tool open over the document in front rides the query, with its own state', () => {
    const at = (query: string) => WorkbenchAddress.parseEditorAddress('/workbench/pages/home', '/workbench', new URLSearchParams(query))?.tool;
    expect(at('draft=d1&tool=workbench-tool-modules&tool-state=order%3Asize-down%2Cpackages')).toEqual({ tool: 'workbench-tool-modules', state: 'order:size-down,packages' });
    expect(at('draft=d1&tool=workbench-tool-modules')).toEqual({ tool: 'workbench-tool-modules', state: null });
    expect(at('draft=d1&tool-state=packages'), 'a state without a tool is nothing').toBeNull();
  });

  it('resolves workbench role routes for hyphenated tile segments and build metadata', () => {
    expect(roleRoute({
      brand: '@acme/shop',
      version: '1.0.0+build.1',
      workbench: { assistant: 'forms/sign-in.submit' },
    }, 'assistant')).toBe('/api/server-action/@acme/shop@1.0.0+build.1/forms/sign-in/server/submit');
  });
});
