// THE I18N BLOCK: a page's words in every language it serves. It draws nothing — other blocks'
// settings reference its values (`{ "$ref": "i18n/t3" }`) and read them in the request's
// language; the block's own job at render time is to ship each visitor only the languages they
// can see. Placed in a page's root like any block, it serves the whole page; a layout carries
// its own for its own words.
import { defineComponentModule, PALETTE_PREVIEW, useIsPreviewMode, usePreviewType, useRoute, useShippedSettings } from '@mosetta/react';
import { I18N_PROVIDER, i18nRefs, valuesFor } from './i18nCommon';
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
  useShippedSettings<II18nSettings>((settings) => (preview ? settings : valuesFor(settings, route?.lang ?? settings.defaultLanguage)));
  return null;
}

// the palette shows what the block is for — it has no face of its own
function I18nComponent() {
  return usePreviewType() === PALETTE_PREVIEW ? <About /> : <I18n />;
}

export default defineComponentModule<II18nSettings>({
  Component: I18nComponent,
  provides: { name: I18N_PROVIDER, refs: i18nRefs, type: 'text' },
  defaultSettings() {
    return { defaultLanguage: 'en', values: {} };
  },
});
