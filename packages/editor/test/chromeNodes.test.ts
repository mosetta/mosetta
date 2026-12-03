// The canvas tools show one control per provider address: the i18n of a page and the one of its
// frame prefab share the language being edited — one switch, not two moving together.
import { describe, expect, it } from 'vitest';
import { ChromeNodeSelector } from '../tiles/canvas/chromeNodes';

const I18N = '@mosetta/i18n-kit@0.0.1/i18n';
const THEME = '@mosetta/ui-kit-react@0.0.1/theme';
const PRICES = 'shop@0.0.1/prices';
const TEXT = '@mosetta/ui-kit-react@0.0.1/text';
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
