/**
 * @doc i18n
 *
 * A page's words in every language the site serves. It draws nothing and takes no children: the
 * texts of other blocks — headings, paragraphs, buttons, links, image captions — reference its
 * values instead of holding words of their own, and read them in the visitor's language. Its
 * `values` hold one text each, by language code; the languages come from the project's settings.
 * One block among the page root's children serves the whole page; a prefab's blocks reach only a
 * translation block inside that prefab. {@link languages} gives a reader the switch.
 */

/**
 * @topic References
 *
 * A value is a key with a text per language: `{"t51": {"en": "Hello", "ru": "Привет"}}`. The
 * `defaultLanguage` entry is the original, the others its translations. Another block shows a
 * value by holding the reference `{"$ref": "i18n/t51"}` in a setting it declares as translatable
 * text — a {@link @mosetta/ui-kit-react/heading|heading's} `text`, an image's caption — and reads it in the
 * language the address names, the original where that language has no text yet. A block finds
 * the nearest translation block of its own document, walking up from where it stands: the first
 * level that holds one wins, so one block among the root's children serves everything on the
 * page, and a block inside a prefab never reads the page's. A new text is a fresh key holding
 * the original alone, then the setting set to its reference.
 */

/**
 * @topic What a visitor receives
 *
 * The page stores every language, but a visitor of the Russian address receives Russian and the
 * original, nothing else: the block narrows its values before they ship, so a page carries no
 * language its reader cannot see. The editor's preview keeps them all — the author switches
 * languages live, without a reload.
 */

/**
 * @pitfall Changing the original drops its translations
 *
 * A translation of words that no longer exist would lie to its readers without anyone noticing.
 * So in the editor, typing new words into a text while the original language is being edited
 * throws that text's translations away, and it counts as untranslated again; typing in another
 * language changes that language alone, and clearing it removes the language from the value.
 * Writing the block's settings directly, keep the rule yourself: change a translation by writing
 * that one language (`values.t51.ru`); change the original by writing the value's whole
 * by-language map at once — the new original with every translation redone to match — or the new
 * original alone, and translate again.
 */

// THE I18N BLOCK: a page's words in every language it serves. It draws nothing — other blocks'
// settings reference its values (`{ "$ref": "i18n/t3" }`) and read them in the request's
// language; the block's own job at render time is to ship each visitor only the languages they
// can see. Placed in a page's root like any block, it serves the whole page; a layout carries
// its own for its own words.
import { defineComponentSide, PALETTE_PREVIEW, useIsPreviewMode, usePreviewType, useRoute, useShippedSettings } from '@mosetta/react';
import { I18N_PROVIDER, I18nCatalog, i18nRefs } from './i18nCommon';
import type { II18nSettings } from './i18nCommon';

function About() {
  return (
    <div style={{ padding: '4px 2px', maxWidth: '260px', color: '#71717a', fontSize: '13px', lineHeight: 1.5 }}>
      Translations for the page: texts of other blocks link to it and read the visitor’s language.
      Draws nothing on the page.
    </div>
  );
}

function I18n() {
  const route = useRoute();
  const preview = useIsPreviewMode();
  // the page stores every language; a visitor of /ru/ gets Russian and the original, nothing
  // else — the editor's preview keeps them all (the author switches languages live)
  useShippedSettings<II18nSettings>((settings) => (preview ? settings : I18nCatalog.valuesFor(settings, route?.lang ?? settings.defaultLanguage)));
  return null;
}

// the palette shows what the block is for — it has no face of its own
function I18nComponent() {
  return usePreviewType() === PALETTE_PREVIEW ? <About /> : <I18n />;
}

export default defineComponentSide<II18nSettings>({
  Component: I18nComponent,
  provides: { name: I18N_PROVIDER, refs: i18nRefs, type: 'text' },
  defaultSettings() {
    return { defaultLanguage: 'en', values: {} };
  },
});
