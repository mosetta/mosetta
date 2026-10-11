// A project's DISCONNECTED distributions (ADR-0059): the Worker names them per request, the runner
// composes the site without their modules (and names it apart), their actions answer no more, and
// the site's pages lose their blocks before they render — on the server and in the browser alike.
import { describe, expect, it } from 'vitest';
import { actionInstruction, disabledDistributionsOf, siteInstruction, siteSet } from '../../server/src/siteComposition';
import type { ICatalogSnapshot } from '../../server/src/siteComposition';
import { catalogOf, graphOf } from '../../server/src/scriptEntries';
import { withoutDistributions } from '../../content/src/units';
import type { IModuleTreeNodeDoc } from '../../content/src/model';

const ROOT = '_ns_mosetta-editor_t_component_n_page_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const SLIDER = '_ns_mosetta-blog_t_component_n_slider_v_0_0_1';

const snap = (): ICatalogSnapshot => {
  const entities = [
    { id: ROOT, dependencies: [] },
    { id: ROOT.replace('_t_component_', '_t_ssr_'), dependencies: [] },
    { id: TEXT, dependencies: [], integrity: 'sha256-a' },
    { id: SLIDER, dependencies: [], integrity: 'sha256-b' },
  ];
  const catalog = catalogOf(entities);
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
    const all = siteSet(roots, snap(), engine);
    const without = siteSet(roots, snap(), engine, ['mosetta-blog']);
    expect(Object.keys(all.siblings)).toContain(`${SLIDER}.js`);
    expect(Object.keys(without.siblings)).not.toContain(`${SLIDER}.js`);
    expect(Object.keys(without.siblings)).toContain(`${TEXT}.js`);
    expect(without.hash).not.toBe(all.hash);
    // even when no page uses what went off: the site's catalog differs, so does its name
    expect(siteSet(roots, snap(), engine, ['mosetta-i18n']).hash).not.toBe(all.hash);
    const instruction = siteInstruction({ engine, preview: false, set: without, registry: [], snap: snap(), disabled: ['mosetta-blog'] });
    expect(instruction.data).toMatchObject({ DISABLED_NAMESPACES: ['mosetta-blog'] });
  });

  it('their server actions answer no more', async () => {
    const refused = actionInstruction('/api/server-action/_ns_mosetta-blog_t_server_n_articles_v_0_0_1/list', [], ['mosetta-blog']);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(404);
    expect(await (refused as Response).json()).toEqual({ error: { code: 'DISTRIBUTION_DISCONNECTED' } });
    expect(actionInstruction('/api/server-action/_ns_mosetta-ui_t_server_n_x_v_0_0_1/run', [], ['mosetta-blog'])).not.toBeInstanceOf(Response);
  });

  it('a page loses their blocks with what they hold; untouched branches keep their identity', () => {
    const kept: IModuleTreeNodeDoc = { id: 'a', reference: TEXT, children: [] };
    const doc: IModuleTreeNodeDoc = {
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
});
