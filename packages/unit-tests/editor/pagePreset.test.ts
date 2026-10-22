// A new page starts from the site's page preset: the preset's blocks copied, the page's own in its
// outlet; without an outlet inside the innermost block; a site without a preset, in its home page's
// frame. The page's ids stay its own; a page that brings the frame itself is taken as it is.
import { describe, expect, it } from 'vitest';
import { homeFrameOf, startedPage } from '../../editor/tiles/content/pagePreset';
import type { IBlueprintNodeDoc } from '../../content/src/model';

const THEME = '_ns_shop_t_prefab_n_theme_v_live';
const HEADER = '_ns_shop_t_prefab_n_header_v_live';
const OUTLET = '_ns_mosetta-ui_t_component_n_outlet_v_0_0_4';
const I18N = '_ns_mosetta-i18n_t_component_n_translations_v_0_0_3';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_4';

const node = (id: string, reference: string, children: IBlueprintNodeDoc[] = [], settings?: Record<string, unknown>): IBlueprintNodeDoc => ({ id, reference, children, ...(settings ? { settings } : {}) });

describe('a new page from the site\'s preset', () => {
  const intro = node('intro', TEXT, [], { text: 'About us' });

  it('the preset\'s blocks, copied, the page\'s own in place of its outlet', () => {
    const preset = [node('words', I18N, [], { values: {} }), node('site', THEME, [node('top', HEADER), node('body', OUTLET), node('bottom', TEXT)])];
    const { children, started } = startedPage(preset, [intro]);
    expect(started).toBe(true);
    expect(children).toEqual([node('words', I18N, [], { values: {} }), node('site', THEME, [node('top', HEADER), intro, node('bottom', TEXT)])]);
    // a copy: the page made never shares a block with the preset
    (children[0].settings as { values: Record<string, unknown> }).values.t1 = 'x';
    expect(preset[0].settings).toEqual({ values: {} });
  });

  it('without an outlet, the page\'s blocks go inside the innermost block', () => {
    expect(startedPage([node('site', THEME, [node('inner', HEADER)])], [intro]).children).toEqual([node('site', THEME, [node('inner', HEADER, [intro])])]);
    expect(startedPage([node('a', I18N), node('b', TEXT)], [intro]).children, 'several blocks at the top: after them — a block of the same kind on top is no frame').toEqual([node('a', I18N), node('b', TEXT), intro]);
  });

  it('the page\'s ids stay its own; the preset\'s give way', () => {
    const { children } = startedPage([node('site', THEME, [node('body', OUTLET)])], [node('site', TEXT)]);
    expect(children).toEqual([node('site-preset', THEME, [node('site', TEXT)])]);
  });

  it('a page that brings the frame itself, or a site with no start, is taken as it is', () => {
    const own = [node('site', THEME, [intro])];
    expect(startedPage([node('site', THEME, [node('body', OUTLET)])], own)).toEqual({ children: own, started: false });
    expect(startedPage([], [intro])).toEqual({ children: [intro], started: false });
  });

  it('a site without a preset: the frame of its home page — its prefabs one inside another, without the home page\'s own blocks', () => {
    const home = [node('site', THEME, [node('hello', TEXT), node('more', TEXT)])];
    expect(homeFrameOf(home)).toEqual([node('site', THEME, [])]);
    expect(homeFrameOf([node('site', THEME, [node('nav', HEADER, [node('hello', TEXT)])])])).toEqual([node('site', THEME, [node('nav', HEADER, [])])]);
    expect(homeFrameOf([node('hello', TEXT)]), 'no prefab: no frame').toEqual([]);
    expect(startedPage(homeFrameOf(home), [intro]).children).toEqual([node('site', THEME, [intro])]);
  });
});
