/**
 * @doc Theme switch
 *
 * Lets the reader pick the theme of the {@link theme} block around it: a row of buttons, one per
 * theme, or a single button that moves to the next theme. The pick is kept in the reader's browser
 * and applied at once; where the theme follows the system, the row may also offer "System", which
 * forgets the pick. Its words are the themes' labels; the "System" label may be a translation
 * reference. Outside any theme there is nothing to switch and it renders nothing.
 */

/**
 * @topic Looks
 *
 * `buttons` — every theme as a button in a bordered row, the active one filled with the theme's
 * primary colour; "System" comes first when `showSystem` is on and the theme follows the system,
 * and is marked while no pick is made. `toggle` — one button showing the current theme's label; a
 * click moves to the next theme in the block's order, round and round, so with two themes it is a
 * light/dark toggle, and it offers no "System". Two parts: `root` — the row or the toggle button;
 * `option` — each button of the row.
 */

/**
 * @pitfall Outside a theme
 *
 * Placed where no theme block is above it, the switch renders nothing on the published page; the
 * editor's canvas shows a dashed hint in its stead. Put it inside the theme — in the header of the
 * frame that holds the theme, as a rule.
 */

// Theme switch node: lets the reader pick the theme of the theme block around it — a row of its
// themes (plus "as the system" where the theme follows the system), or one button that moves to
// the next. The pick is the theme control's business (`useTheme`): kept in the reader's browser,
// put on the page at once. Outside any theme there is nothing to switch, and nothing renders.
import { defineComponentSide, useIsPreviewMode, useSettings, useStyler, useTheme } from '@mosetta/react';
import { IThemeSwitchSettings } from './themeSwitchCommon';
import './themeSwitch.styles.css';

export default defineComponentSide<IThemeSwitchSettings>({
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
