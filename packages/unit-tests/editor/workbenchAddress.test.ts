// The workbench's address: a path names the view, the version query names what the front tab
// shows, `open` carries every tab — and a mangled address degrades to Home or to fewer tabs,
// never to an error.
import { describe, expect, it } from 'vitest';
import {
  basePathOf,
  parseEditorAddress,
  parseOpenDocs,
  parseWorkbenchPath,
  pathOfView,
  serializeOpenDocs,
  scopeHref,
} from '../../editor/tiles/workbench/workbenchAddress';

const query = (search: string) => new URLSearchParams(search);

describe('workbench address', () => {
  it('keeps scope selection across lists and versions while document identity remains independent', () => {
    expect(scopeHref('/workbench/pages/blog?draft=d1#heading', 'blog')).toBe('/workbench/pages/blog?draft=d1&scope=blog#heading');
    expect(scopeHref('/workbench/prefabs?scope=blog', 'common')).toBe('/workbench/prefabs');
    expect(parseWorkbenchPath('/workbench/scopes', '/workbench', query('scope=blog'))).toEqual({ view: 'scopes' });
    expect(parseWorkbenchPath('/workbench/scopes/new', '/workbench', query('scope=blog'))).toEqual({ view: 'scopes', scopeId: 'new' });
    expect(pathOfView('/edit', { view: 'scopes', scopeId: 'blog' }).pathname).toBe('/edit/scopes/blog');
    expect(parseWorkbenchPath('/workbench/pages/home', '/workbench', query('scope=blog&rev=3'))).toEqual({ view: 'editor', kind: 'pages', page: 'home', revision: 3 });
  });
  it('the base is the pattern without its rest tail; without a pattern, the first segment', () => {
    expect(basePathOf('/workbench/{...rest}', '/workbench/pages')).toBe('/workbench');
    expect(basePathOf('/editor/{...tail}', '/')).toBe('/editor');
    expect(basePathOf('/workbench', '/x')).toBe('/workbench');
    expect(basePathOf('/workbench/telemetry', '/workbench/telemetry')).toBe('/workbench');
    expect(basePathOf('/workbench/telemetry/events', '/workbench/telemetry/events')).toBe('/workbench');
    expect(basePathOf('/workbench/telemetry/metrics', '/workbench/telemetry/metrics')).toBe('/workbench');
    expect(basePathOf('/admin/workbench/telemetry/events', '/admin/workbench/telemetry/events')).toBe('/admin/workbench');
    expect(basePathOf(null, '/workbench/pages/home')).toBe('/workbench');
    expect(basePathOf(null, '/')).toBe('/');
  });

  it('the path names the view: home, a list, the editor with its page and version', () => {
    expect(parseWorkbenchPath('/workbench', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(parseWorkbenchPath('/workbench/', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(parseWorkbenchPath('/workbench/pages', '/workbench', query(''))).toEqual({ view: 'list', kind: 'pages' });
    expect(parseWorkbenchPath('/workbench/prefabs', '/workbench', query(''))).toEqual({ view: 'list', kind: 'prefabs' });
    expect(parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?draft=abc12345')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home', draftId: 'abc12345' });
    expect(parseWorkbenchPath('/workbench/prefabs/blogLayout', '/workbench', query('?rev=3')))
      .toEqual({ view: 'editor', kind: 'prefabs', page: 'blogLayout', revision: 3 });
    // the page alone: the version is still to be decided
    expect(parseWorkbenchPath('/workbench/pages/home', '/workbench', query('')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home' });
    // the draft wins over a revision named beside it; a bad revision is no revision
    expect(parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?draft=d1&rev=2')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home', draftId: 'd1' });
    expect(parseWorkbenchPath('/workbench/pages/home', '/workbench', query('?rev=0')))
      .toEqual({ view: 'editor', kind: 'pages', page: 'home' });
  });

  it('the API: a list of cards, each item a page of its own; a palette from another site is added on a page too', () => {
    expect(parseWorkbenchPath('/workbench/api', '/workbench', query(''))).toEqual({ view: 'api' });
    expect(parseWorkbenchPath('/workbench/api/hooksStripe', '/workbench', query(''))).toEqual({ view: 'api', address: 'hooksStripe' });
    expect(pathOfView('/workbench', { view: 'api', address: 'new' }).pathname).toBe('/workbench/api/new');
    expect(parseWorkbenchPath('/workbench/palettes/new', '/workbench', query('?publisher=x'))).toEqual({ view: 'distributions', adding: true });
    expect(pathOfView('/workbench', { view: 'distributions', adding: true }).pathname).toBe('/workbench/palettes/new');
    expect(parseWorkbenchPath('/workbench/api/a/b', '/workbench', query('')), 'nothing deeper').toEqual({ view: 'home' });
  });

  it('the assistant\'s room has an address of its own', () => {
    expect(parseWorkbenchPath('/workbench/assistant', '/workbench', query(''))).toEqual({ view: 'studio' });
    expect(pathOfView('/workbench', { view: 'studio' }).pathname).toBe('/workbench/assistant');
    expect(parseWorkbenchPath('/workbench/assistant/x', '/workbench', query('')), 'nothing under it').toEqual({ view: 'home' });
  });

  it('the distributions have an address of their own — the opened one rides the query', () => {
    expect(parseWorkbenchPath('/workbench/palettes', '/workbench', query('?palette=mosetta-ui'))).toEqual({ view: 'distributions' });
    expect(pathOfView('/workbench', { view: 'distributions' })).toEqual({ pathname: '/workbench/palettes', version: {} });
    // a distribution is no document: a name after it is nothing known
    expect(parseWorkbenchPath('/workbench/palettes/mosetta-ui', '/workbench', query(''))).toEqual({ view: 'home' });
  });

  it('an address that names nothing known is Home', () => {
    expect(parseWorkbenchPath('/workbench/things', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(parseWorkbenchPath('/workbench/pages/home/extra', '/workbench', query(''))).toEqual({ view: 'home' });
    expect(parseWorkbenchPath('/elsewhere', '/workbench', query(''))).toEqual({ view: 'home' });
  });

  it('a view becomes a path and its version query — round trip', () => {
    expect(pathOfView('/workbench', { view: 'home' })).toEqual({ pathname: '/workbench', version: {} });
    expect(pathOfView('/workbench', { view: 'list', kind: 'prefabs' })).toEqual({ pathname: '/workbench/prefabs', version: {} });
    expect(pathOfView('/workbench', { view: 'editor', kind: 'pages', page: 'home', draftId: 'd1' }))
      .toEqual({ pathname: '/workbench/pages/home', version: { draft: 'd1' } });
    expect(pathOfView('/workbench', { view: 'editor', kind: 'prefabs', page: 'card', revision: 4 }))
      .toEqual({ pathname: '/workbench/prefabs/card', version: { rev: '4' } });
    expect(pathOfView('/', { view: 'list', kind: 'pages' }).pathname).toBe('/pages');
    for (const view of [
      { view: 'home' as const },
      { view: 'list' as const, kind: 'pages' as const },
      { view: 'editor' as const, kind: 'pages' as const, page: 'blogPost', draftId: 'x1' },
      { view: 'editor' as const, kind: 'prefabs' as const, page: 'frame', revision: 2 },
    ]) {
      const { pathname, version } = pathOfView('/workbench', view);
      expect(parseWorkbenchPath(pathname, '/workbench', new URLSearchParams(version))).toEqual(view);
    }
  });

  it('the open tabs ride one parameter, pages and prefabs, drafts and revisions', () => {
    const docs = [
      { kind: 'pages' as const, page: 'home', draftId: 'd1' },
      { kind: 'pages' as const, page: 'blog', revision: 3 },
      { kind: 'prefabs' as const, page: 'blogLayout', draftId: 'd2' },
    ];
    const value = serializeOpenDocs(docs);
    expect(value).toBe('home__d1~blog__r.3~prefab.blogLayout__d2');
    expect(parseOpenDocs(value)).toEqual(docs);
    // nothing open, or only tabs still deciding their version: the parameter leaves the address
    expect(serializeOpenDocs([])).toBeNull();
    expect(serializeOpenDocs([{ kind: 'pages', page: 'home' }])).toBeNull();
  });

  it('a mangled entry is dropped and the rest survive', () => {
    expect(parseOpenDocs('home__d1~broken~__d2~prefab.__d3~x__r.0~y__r.x~ok__r.7'))
      .toEqual([{ kind: 'pages', page: 'home', draftId: 'd1' }, { kind: 'pages', page: 'ok', revision: 7 }]);
    expect(parseOpenDocs(null)).toEqual([]);
    expect(parseOpenDocs('')).toEqual([]);
  });

  it('the editor tool open over the document in front rides the query, with its own state', () => {
    const at = (query: string) => parseEditorAddress('/workbench/pages/home', '/workbench', new URLSearchParams(query))?.tool;
    expect(at('draft=d1&tool=workbench-tool-modules&tool-state=order%3Asize-down%2Cpackages')).toEqual({ tool: 'workbench-tool-modules', state: 'order:size-down,packages' });
    expect(at('draft=d1&tool=workbench-tool-modules')).toEqual({ tool: 'workbench-tool-modules', state: null });
    expect(at('draft=d1&tool-state=packages'), 'a state without a tool is nothing').toBeNull();
  });
});
