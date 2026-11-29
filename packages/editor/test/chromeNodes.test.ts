// The canvas tools show one control per provider address: the i18n of a page and the one of its
// frame prefab share the language being edited — one switch, not two moving together.
import { describe, expect, it } from 'vitest';
import { ChromeNodeSelector } from '../tiles/canvas/chromeNodes';

const I18N = '_ns_mosetta-i18n_t_component_n_i18n_v_0_0_1';
const THEME = '_ns_mosetta-ui_t_component_n_theme_v_0_0_1';
const PRICES = '_ns_shop_t_component_n_prices_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const declarations: Record<string, object> = {
  [I18N]: { provides: { name: 'i18n', refs: {} } },
  [THEME]: { editorChrome: true },
  [PRICES]: { provides: { name: 'prices', addressedBy: 'id', refs: {} } },
  [TEXT]: {},
};
const node = (id: string, reference: string) => ({ id, reference, settings: {} });

describe('ChromeNodeSelector.select', () => {
  it('one control per provider address, the first in the tree; a block that is no provider brings its own', () => {
    const picked = ChromeNodeSelector.select(
      [node('post-frame/fp-i18n', I18N), node('site/theme', THEME), node('pp-i18n', I18N), node('footer-theme', THEME), node('a', PRICES), node('b', PRICES), node('t', TEXT)],
      (reference) => declarations[reference],
      () => true,
    );
    expect(picked.map((n) => n.id)).toEqual(['post-frame/fp-i18n', 'site/theme', 'footer-theme', 'a', 'b']);
  });

  it('a block without an editor brings nothing', () => {
    expect(ChromeNodeSelector.select([node('pp-i18n', I18N)], (reference) => declarations[reference], () => false)).toEqual([]);
  });
});
