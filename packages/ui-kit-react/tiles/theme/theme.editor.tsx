// The theme's form. Two halves: the THEMES (a tab each — its name, light or dark, the default one)
// and the VARIABLES (a human name and a CSS name each, and the value in the theme picked above).
// The variables every block may count on (the theme roles) are marked: they can be removed, but
// the kit then falls back to its own look for them.
import { ReactElement, useState } from 'react';
import {
  BlockInspector,
  defineEditorSide,
  PageInspector,
  useEditorSubject,
  useEditorView,
  useSettingsDraft,
} from '@mosetta/react/editor';
import { FormLabel } from '@mosetta/ui';
import { cleanThemeSettings, defaultThemeSettings } from '@mosetta/core/internal';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IThemeSettings, IThemeVariant } from './themeCommon';
import { ThemeEditorModel } from './themeEditorModel';
import { ThemeFlags, ThemeTabs, ThemeVariableRow } from './themeEditorSections';
import './theme.styles.css';

/** Siblings of the same distribution at the same version — a preview tree names full references. */
const UI = (name: string): string => `@mosetta/ui-kit-react@0.0.1/${name}`;

/**
 * The canvas's control: which of the theme's themes the canvas shows the page in — the author's
 * view, never kept for readers. "As the page decides" leaves it to the system and the default.
 */
function ThemeChrome(): ReactElement | null {
  const settings = cleanThemeSettings(useEditorSubject<IThemeSettings>());
  const view = useEditorView<{ id: string }>(`theme:${settings?.storageKey ?? 'site'}`);
  if (!settings || !view || settings.themes.length < 2) return null;
  return (
    <select aria-label="Theme the canvas shows"
            data-test-id="theme-view"
            value={view.view?.id ?? ''}
            onChange={(e) => view.set(e.target.value ? { id: e.target.value } : null)}
            style={{ font: 'inherit', border: 0, backgroundColor: 'transparent' }}>
      <option value="">theme · as the page decides</option>
      {settings.themes.map((t) => (
        <option key={t.id}
                value={t.id}>{`theme · ${t.label}`}</option>
      ))}
    </select>
  );
}

function ThemeForm(): ReactElement {
  const { draft, update } = useSettingsDraft<IThemeSettings>();
  const settings = cleanThemeSettings(draft) ?? defaultThemeSettings();
  const { variables, themes } = settings;
  const [picked, setPicked] = useState(settings.defaultTheme);
  const theme = themes.find((t) => t.id === picked) ?? themes[0];

  function patchCurrentTheme(patch: Partial<IThemeVariant>): void {
    update({ themes: ThemeEditorModel.patchTheme(themes, theme.id, patch) });
  }
  function handleAddTheme(): void {
    const added = ThemeEditorModel.addTheme(themes, theme);
    update({ themes: added.themes });
    setPicked(added.id);
  }
  function handleRemoveTheme(): void {
    const removed = ThemeEditorModel.removeTheme(settings, theme.id);
    if (!removed) return;
    update(removed.patch);
    setPicked(removed.nextPicked);
  }

  return (
    <div className="dui-root ui-theme-editor">
      <FormLabel>Themes</FormLabel>
      <ThemeTabs themes={themes}
                 activeId={theme.id}
                 defaultTheme={settings.defaultTheme}
                 onPick={setPicked}
                 onAdd={handleAddTheme} />
      <div className="ui-theme-editor__theme">
        <input className="ui-theme-editor__input ui-theme-editor__theme-name"
               value={theme.label}
               aria-label="Theme name"
               data-field="theme.label"
               onChange={(e) => patchCurrentTheme({ label: e.target.value })} />
        <select className="ui-theme-editor__input ui-theme-editor__scheme"
                aria-label="Light or dark"
                data-field="theme.scheme"
                value={theme.scheme}
                onChange={(e) => patchCurrentTheme({ scheme: e.target.value === 'dark' ? 'dark' : 'light' })}>
          <option value="light">light</option>
          <option value="dark">dark</option>
        </select>
        <button type="button"
                className="ui-theme-editor__icon-button"
                disabled={themes.length < 2}
                title={themes.length < 2 ? 'The last theme stays' : `Remove the theme ${theme.label}`}
                aria-label={`Remove the theme ${theme.label}`}
                onClick={handleRemoveTheme}>×</button>
      </div>
      <ThemeFlags settings={settings}
                  themeId={theme.id}
                  onUpdate={update} />
      <FormLabel>{`Variables — values in «${theme.label}»`}</FormLabel>
      <div className="ui-theme-editor__variables">
        {variables.map((variable) => (
          <ThemeVariableRow key={variable.key}
                            variable={variable}
                            value={theme.values[variable.key] ?? ''}
                            onSetValue={(value) => update({ themes: ThemeEditorModel.setThemeValue(themes, theme.id, { key: variable.key, value }) })}
                            onRename={(label) => update(ThemeEditorModel.renameVariable(settings, variable, label))}
                            onPatch={(patch) => update({ variables: ThemeEditorModel.patchVariable(variables, variable.key, patch) })}
                            onRemove={() => update(ThemeEditorModel.removeVariable(settings, variable.key))} />
        ))}
      </div>
      <button type="button"
              className="ui-theme-editor__tab ui-theme-editor__tab--add ui-theme-editor__add-variable"
              data-action="add-variable"
              onClick={() => update({ variables: ThemeEditorModel.addVariable(variables) })}>+ Variable</button>
      <BlockInspector tab="other">
        <FormLabel>Remembered as</FormLabel>
        <input className="ui-theme-editor__input ui-theme-editor__wide"
               value={settings.storageKey}
               aria-label="Remembered as"
               data-field="storageKey"
               onChange={(e) => update({ storageKey: ThemeEditorModel.slug(e.target.value) || 'site' })} />
        <span className="ui-theme-editor__hint">
          A reader's pick of theme is remembered under this name — the same name on every page
          shares one pick.
        </span>
      </BlockInspector>
    </div>
  );
}

export default defineEditorSide({
  // A theme alone shows nothing: the specimen is its dark theme around a heading and a button.
  preview: {
    children: [{
      id: 'theme',
      reference: UI('theme'),
      settings: { ...defaultThemeSettings(), defaultTheme: 'dark', followSystem: false, storageKey: 'preview' },
      children: [{
        id: 'theme-card',
        reference: UI('card'),
        settings: { title: 'Themed', description: 'Colours, fonts and corners come from the theme' },
        children: [{ id: 'theme-button', reference: UI('button'), settings: { text: 'Primary', href: '', variant: 'default', size: 'default' }, children: [] }],
      }],
    }],
  },
  Component() {
    return (
      <>
        <BlockInspector><ThemeForm /></BlockInspector>
        <PageInspector><ThemeChrome /></PageInspector>
      </>
    );
  },
});
