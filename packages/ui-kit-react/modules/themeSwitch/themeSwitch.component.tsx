// Theme switch node: lets the reader pick the theme of the theme block around it — a row of its
// themes (plus "as the system" where the theme follows the system), or one button that moves to
// the next. The pick is the theme control's business (`useTheme`): kept in the reader's browser,
// put on the page at once. Outside any theme there is nothing to switch, and nothing renders.
import { defineComponentModule, useIsPreviewMode, useSettings, useStyler, useTheme } from '@mosetta/react';
import { IThemeSwitchSettings } from './themeSwitchCommon';
import './themeSwitch.styles.css';

export default defineComponentModule<IThemeSwitchSettings>({
  Component() {
    const styler = useStyler();
    const { look, showSystem, systemLabel } = useSettings<IThemeSwitchSettings>();
    const theme = useTheme();
    const preview = useIsPreviewMode();
    if (!theme || theme.themes.length === 0) {
      return preview ? <span className="ui-theme-switch__hint">Theme switch — place it inside a theme</span> : null;
    }
    if (look === 'toggle') {
      const at = theme.themes.findIndex((t) => t.id === theme.active);
      const next = theme.themes[(at + 1) % theme.themes.length];
      return (
        <button type="button"
                {...styler.part('root')}
                className="ui-theme-switch__toggle"
                aria-label={`Switch to the ${next.label} theme`}
                title={`Switch to ${next.label}`}
                onClick={() => theme.select(next.id)}>
          {theme.themes[at]?.label ?? next.label}
        </button>
      );
    }
    const option = (key: string, label: string, current: boolean, pick: () => void) => (
      <button key={key}
              type="button"
              {...styler.part('option')}
              className="ui-theme-switch__option"
              aria-pressed={current}
              aria-current={current ? 'true' : undefined}
              onClick={pick}>
        {label}
      </button>
    );
    return (
      <div {...styler.part('root')}
           className="ui-theme-switch"
           role="group"
           aria-label="Theme">
        {showSystem && theme.followSystem ? option('__system', systemLabel || 'System', theme.chosen === null, () => theme.select(null)) : null}
        {theme.themes.map((t) => option(t.id, t.label, theme.chosen === t.id || (theme.chosen === null && !(showSystem && theme.followSystem) && theme.active === t.id), () => theme.select(t.id)))}
      </div>
    );
  },
  // may be linked to a provider (i18n) instead of holding the words itself
  bindable: { systemLabel: 'text' },
  defaultSettings() {
    return { look: 'buttons', showSystem: true, systemLabel: 'System' };
  },
});
