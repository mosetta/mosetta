// A project's DISCONNECTED distributions (ADR-0059): the Worker names them per request, the runner
// composes the site without their modules (and names it apart), their actions answer no more, and
// the site's pages lose their blocks before they render — on the server and in the browser alike.
import { describe, expect, it } from 'vitest';
import { actionLineInstruction, disabledDistributionsOf, siteLineInstruction, siteLineSet } from '../../server/src/siteComposition';
import type { IFactoryTileDescriptor } from '../../server/src/siteComposition';
import { tileDescriptorsOf, graphOf } from '../../server/src/scriptEntries';
import { withoutDistributions } from '../../content/src/units';
import { editorStandIn, EDITOR_BRIDGE_NODE_ID, withEditorBridge } from '../../server/src/editorBridge';
import { PreviewStandInTree } from '../../editor/tiles/previewBridge/standIn';
import type { IBlueprint } from '../../server/src/types';
import type { IBlueprintNodeDoc } from '../../content/src/model';

const ROOT = '_ns_mosetta-editor_t_component_n_page_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const SLIDER = '_ns_mosetta-blog_t_component_n_slider_v_0_0_1';

const snap = (): IFactoryTileDescriptor => {
  const entities = [
    { id: ROOT, dependencies: [] },
    { id: ROOT.replace('_t_component_', '_t_ssr_'), dependencies: [] },
    { id: TEXT, dependencies: [], integrity: 'sha256-a' },
    { id: SLIDER, dependencies: [], integrity: 'sha256-b' },
  ];
  const catalog = tileDescriptorsOf(entities);
  return { entities, catalog, graph: graphOf(catalog) };
};
const roots = { v: 1 as const, pages: { home: { root: ROOT, refs: [ROOT, TEXT, SLIDER] } }, prefabs: {} };
const engine = ROOT.replace('_t_component_', '_t_ssr_');

describe('disconnected distributions', () => {
  it('the header names them: well-formed, each once, in order', () => {
    expect(disabledDistributionsOf(new Headers({ 'x-mosetta-disabled-distributions': ' mosetta-i18n,mosetta-blog,,Bad Name,mosetta-blog' })))
      .toEqual(['mosetta-blog', 'mosetta-i18n']);
    expect(disabledDistributionsOf(new Headers())).toEqual([]);
  });

  it('the site is composed without their modules, and named apart from the site with them', () => {
    const all = siteLineSet(roots, snap(), engine);
    const without = siteLineSet(roots, snap(), engine, ['mosetta-blog']);
    expect(Object.keys(all.siblings)).toContain(`${SLIDER}.js`);
    expect(Object.keys(without.siblings)).not.toContain(`${SLIDER}.js`);
    expect(Object.keys(without.siblings)).toContain(`${TEXT}.js`);
    expect(without.hash).not.toBe(all.hash);
    // even when no page uses what went off: the site's catalog differs, so does its name
    expect(siteLineSet(roots, snap(), engine, ['mosetta-i18n']).hash).not.toBe(all.hash);
    const instruction = siteLineInstruction({ engine, preview: false, set: without, registry: [], snap: snap(), disabled: ['mosetta-blog'] });
    expect(instruction.data).toMatchObject({ DISABLED_NAMESPACES: ['mosetta-blog'] });
  });

  it('their server actions answer no more', async () => {
    const refused = actionLineInstruction('/api/server-action/_ns_mosetta-blog_t_server_n_articles_v_0_0_1/list', [], ['mosetta-blog']);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(404);
    expect(await (refused as Response).json()).toEqual({ error: { code: 'DISTRIBUTION_DISCONNECTED' } });
    const UI_ACTION = '_ns_mosetta-ui_t_server_n_x_v_0_0_1';
    const site = { ...snap(), privateTileHostOf: new Map([[UI_ACTION, 'host']]) };
    expect(actionLineInstruction(`/api/server-action/${UI_ACTION}/run`, [], ['mosetta-blog'], [], site)).not.toBeInstanceOf(Response);
  });

  it('a page loses their blocks with what they hold; untouched branches keep their identity', () => {
    const kept: IBlueprintNodeDoc = { id: 'a', reference: TEXT, children: [] };
    const doc: IBlueprintNodeDoc = {
      id: 'page',
      reference: ROOT,
      children: [
        kept,
        { id: 'frame/slides', reference: SLIDER, children: [{ id: 'frame/inner', reference: TEXT, children: [] }] },
        { id: 'box', reference: TEXT, children: [{ id: 'deep', reference: SLIDER, children: [] }] },
      ],
    };
    const pruned = withoutDistributions(doc, ['mosetta-blog']);
    expect(pruned.children.map((c) => c.id)).toEqual(['a', 'box']);
    expect(pruned.children[1].children).toEqual([]);
    expect(pruned.children[0]).toBe(kept);
    expect(withoutDistributions(doc, []), 'nothing off: the very document').toBe(doc);
  });

  // the EDITOR's preview keeps the place: a placeholder of the agent's own module under the
  // block's very id — the author sees what the site leaves out, selects it, takes it away
  const BRIDGE = '_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_1';
  const childrenOf = (doc: IBlueprint): IBlueprintNodeDoc[] => (doc as unknown as IBlueprintNodeDoc).children;
  const page = (): IBlueprintNodeDoc => ({
    id: 'page',
    reference: ROOT,
    children: [
      { id: 'a', reference: TEXT, children: [] },
      { id: 'slides', reference: SLIDER, slot: 'aside', children: [{ id: 'inner', reference: TEXT, children: [] }] },
    ],
  });

  it('the editable preview stands in for their blocks, under their ids, in their slots', () => {
    const shown = withoutDistributions(page(), ['mosetta-blog'], editorStandIn(BRIDGE));
    expect(shown.children.map((c) => c.id)).toEqual(['a', 'slides']);
    expect(shown.children[1]).toEqual({ id: 'slides', reference: BRIDGE, slot: 'aside', settings: { standIn: SLIDER }, children: [], ssr: false });
    // the agent learns what is off: it stands in alike for every tree the editor sends it later
    const attached = withEditorBridge(shown as unknown as IBlueprint, BRIDGE, ['mosetta-blog']);
    const agent = childrenOf(attached).find((c) => c.id === EDITOR_BRIDGE_NODE_ID);
    expect(agent?.settings).toEqual({ disconnected: ['mosetta-blog'] });
    expect(childrenOf(withEditorBridge(shown as unknown as IBlueprint, BRIDGE)).at(-1)?.settings, 'nothing off: the agent as ever').toEqual({});
  });

  it('the agent stands in for them in a tree the editor sends, as the server did', () => {
    const sent = page() as unknown as Parameters<typeof PreviewStandInTree.withStandIns>[0];
    const shown = PreviewStandInTree.withStandIns(sent, ['mosetta-blog'], BRIDGE) as unknown as IBlueprintNodeDoc;
    expect(shown.children[1]).toEqual(withoutDistributions(page(), ['mosetta-blog'], editorStandIn(BRIDGE)).children[1]);
    expect(PreviewStandInTree.withStandIns(sent, [], BRIDGE), 'nothing off: the very tree').toBe(sent);
  });
});
