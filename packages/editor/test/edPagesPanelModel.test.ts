import { describe, expect, it } from 'vitest';
import type { IPageListEntry } from '../tiles/content/contentCommon';
import { PagesPanelModel } from '../tiles/pagesPanel/pagesPanelModel';
import { PagesSearch } from '../tiles/pagesPanel/pagesSearch';
import { RouteTreeBuilder } from '../tiles/pagesPanel/routeTree';
import { PREVIEW_HELLO, PREVIEW_PORT, PREVIEW_PROTOCOL_VERSION, PreviewBridgeProtocol } from '../tiles/previewBridge/previewBridgeCommon';

function makeEntity(overrides: Partial<IPageListEntry> = {}): IPageListEntry {
  return {
    name: 'blogPost',
    target: 'default',
    livePattern: '/blog/{slug}',
    meta: { scopeId: 'main', live: 2, versions: { 2: 'published', 1: 'archived' } },
    drafts: [
      { id: 'd2-long-id', createdAt: '2026-10-02T00:00:00Z', baseRev: 2, title: 'v2 draft', pattern: '/blog/{slug}' },
      { id: 'd1-long-id', createdAt: '2026-10-01T00:00:00Z', baseRev: 1, title: null, pattern: null },
    ],
    ...overrides,
  };
}

describe('PagesPanelModel', () => {
  it('derives route view-models, sorted revisions/drafts, and draft labels', () => {
    const entity = makeEntity();
    expect(PagesPanelModel.routeVmOf(entity, 'pages').pattern).toBe('/blog/{slug}');
    expect(PagesPanelModel.routeVmOf(entity, 'prefabs').pattern).toBe('blogPost');
    expect(PagesPanelModel.isConcreteRoute('/blog/{slug}')).toBe(false);
    expect(PagesPanelModel.isConcreteRoute('/about')).toBe(true);

    const { revisions, drafts } = PagesPanelModel.versionsOf(entity);
    expect(revisions.map((r) => r.rev)).toEqual([1, 2]);
    expect(drafts.map((d) => PagesPanelModel.draftLabel(d))).toEqual(['d1-long-', 'v2 draft']);
  });

  it('groups ranked routes and flattens tree rows respecting folder folding and search bypass', () => {
    const routes = [
      PagesPanelModel.routeVmOf(makeEntity({ name: 'home', livePattern: '/' }), 'pages'),
      PagesPanelModel.routeVmOf(makeEntity({ name: 'apiDocs', livePattern: '/docs/api/index' }), 'pages'),
    ];
    const ranked = PagesSearch.rankPaths(routes, '', (r) => r.pattern);
    const groups = PagesPanelModel.groupRankedRoutes(ranked, 'pages');
    expect(groups.map(([key]) => key)).toEqual(['/', '/docs']);

    const tree = RouteTreeBuilder.build(routes, (r) => r.pattern);
    const folded = new Set(['/docs']);
    expect(PagesPanelModel.flattenTreeRows(tree, folded, false).map((r) => r.node.path)).toEqual(['/', '/docs']);
    expect(PagesPanelModel.flattenTreeRows(tree, folded, true).map((r) => r.node.path)).toEqual([
      '/', '/docs', '/docs/api', '/docs/api/index',
    ]);
  });

  it('maps workbench views to segment names exhaustively', () => {
    expect(PagesPanelModel.segmentOfView({ view: 'distributions' })).toBe('palettes');
    expect(PagesPanelModel.segmentOfView({ view: 'api' })).toBe('api');
    expect(PagesPanelModel.segmentOfView({ view: 'list', kind: 'prefabs' })).toBe('prefabs');
    expect(PagesPanelModel.segmentOfView({ view: 'home' })).toBeUndefined();
    expect(PagesPanelModel.segmentOfView(null)).toBeUndefined();
  });
});

describe('PreviewBridgeProtocol', () => {
  it('builds bridge ids and validates hello/port-offer envelopes', () => {
    expect(PreviewBridgeProtocol.bridgeIdOf({ namespace: 'mosetta-editor', type: 'component', name: 'canvas', version: '0_0_9' }))
      .toBe('_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_9');
    expect(PreviewBridgeProtocol.isHello({ mosetta: PREVIEW_HELLO, protocol: PREVIEW_PROTOCOL_VERSION })).toBe(true);
    expect(PreviewBridgeProtocol.isHello({ mosetta: PREVIEW_HELLO, protocol: 99 })).toBe(false);
    expect(PreviewBridgeProtocol.isPortOffer({ mosetta: PREVIEW_PORT, protocol: PREVIEW_PROTOCOL_VERSION })).toBe(true);
    expect(PreviewBridgeProtocol.isPortOffer(null)).toBe(false);
  });
});
