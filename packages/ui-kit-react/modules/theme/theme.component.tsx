// Theme node: the project's colours and fonts as custom properties on the page
// (`--theme-color-<name>`, `--theme-font-<name>`), its Google fonts linked. It draws nothing on a
// live page — styled blocks refer to it (`var(--theme-color-ink)`); in the editor it shows its
// swatches so it can be found and picked. Declared once: a project keeps it in a prefab and puts
// that prefab into its frame.
import { defineComponentModule, useAddToHead, useIsPreviewMode, useNode, useSettings } from '@mosetta/react';
import { googleFontsHref, themeCss } from '@mosetta/core';
import { IThemeSettings } from './themeCommon';
import './theme.styles.css';

export default defineComponentModule<IThemeSettings>({
  Component() {
    const theme = useSettings<IThemeSettings>();
    const { id } = useNode();
    const addToHead = useAddToHead();
    addToHead(`theme:${id}`, 'style', { 'data-mosetta-theme': id }, themeCss(theme));
    const fonts = googleFontsHref(theme);
    if (fonts) addToHead(`theme-fonts:${id}`, 'link', { rel: 'stylesheet', href: fonts });
    if (!useIsPreviewMode()) return null;
    return (
      <div className="ui-theme"
           title="Theme">
        <span className="ui-theme-label">Theme</span>
        {(theme.colors ?? []).map((c) => <span key={c.name}
                                               className="ui-theme-swatch"
                                               style={{ background: `var(--theme-color-${c.name})` }} />)}
        {(theme.fonts ?? []).map((f) => <span key={f.name}
                                              className="ui-theme-font"
                                              style={{ fontFamily: `var(--theme-font-${f.name})` }}>Aa</span>)}
      </div>
    );
  },
  defaultSettings() {
    return {
      colors: [{ name: 'ink', value: '#1b1f33' }, { name: 'accent', value: '#2f5bea' }, { name: 'surface', value: '#ffffff' }],
      fonts: [{ name: 'body', family: 'Inter', google: true }],
    };
  },
});
