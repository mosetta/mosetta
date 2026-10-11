// The theme's form. Two halves: the THEMES (a tab each — its name, light or dark, the default one)
// and the VARIABLES (a human name and a CSS name each, and the value in the theme picked above).
// The variables every block may count on (the theme roles) are marked: they can be removed, but
// the kit then falls back to its own look for them.
import { useState } from 'react';
import { BlockInspector, defineEditorModule, PageInspector, useEditorSubject, useEditorView, useSettingsDraft } from '@mosetta/react';
import { FormLabel } from '@mosetta/ui';
import { cleanThemeSettings, defaultThemeSettings, THEME_ROLES, themeVariable } from '@mosetta/core';
import type { IThemeVariable, TThemeVariableKind } from '@mosetta/core';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IThemeSettings, IThemeVariant } from './themeCommon';
import './theme.styles.css';

const HEX = /^#[0-9a-f]{6}$/i;
const ROLE_KEYS = new Set(THEME_ROLES.map((r) => r.key));

/** a CSS-safe name from what the author typed: `Brand blue` → `brand-blue` */
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '').slice(0, 32);

const freeName = (base: string, taken: readonly string[]): string => {
  let name = base || 'item';
  for (let i = 2; taken.includes(name); i += 1) name = `${base}-${i}`;
  return name;
};

/**
 * The canvas's control: which of the theme's themes the canvas shows the page in — the author's
 * view, never kept for readers. "As the page decides" leaves it to the system and the default.
 */
function ThemeChrome() {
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
      {settings.themes.map((t) => <option key={t.id}
                                          value={t.id}>{`theme · ${t.label}`}</option>)}
    </select>
  );
}

/** siblings of the SAME distribution at the SAME version — a preview tree names full references */
const UI = (name: string) => `_ns_mosetta-ui_t_component_n_${name}_v_0_0_1`;

function ThemeForm() {
  const { draft, update } = useSettingsDraft<IThemeSettings>();
  const settings = cleanThemeSettings(draft) ?? defaultThemeSettings();
  const { variables, themes } = settings;
  const [picked, setPicked] = useState(settings.defaultTheme);
  const theme = themes.find((t) => t.id === picked) ?? themes[0];

  const setThemes = (next: IThemeVariant[]) => update({ themes: next });
  const setTheme = (patch: Partial<IThemeVariant>) => setThemes(themes.map((t) => (t.id === theme.id ? { ...t, ...patch } : t)));
  const setValue = (key: string, value: string) => setTheme({ values: { ...theme.values, [key]: value } });
  const setVariable = (key: string, patch: Partial<IThemeVariable>) => update({ variables: variables.map((v) => (v.key === key ? { ...v, ...patch } : v)) });

  const addTheme = () => {
    const id = freeName('theme', themes.map((t) => t.id));
    // a new theme starts as a copy of the one on screen — most themes are variations
    setThemes([...themes, { ...theme, id, label: `Theme ${themes.length + 1}` }]);
    setPicked(id);
  };
  const removeTheme = () => {
    if (themes.length < 2) return;
    const rest = themes.filter((t) => t.id !== theme.id);
    update({ themes: rest, ...(settings.defaultTheme === theme.id ? { defaultTheme: rest[0].id } : {}) });
    setPicked(rest[0].id);
  };
  const addVariable = () => {
    const key = freeName('custom', variables.map((v) => v.key));
    update({ variables: [...variables, { key, label: 'Custom', kind: 'color' }] });
  };
  const renameVariable = (variable: IThemeVariable, label: string) => {
    // a variable of the author's own follows its name; a role keeps the name the blocks read
    if (ROLE_KEYS.has(variable.key)) {
      setVariable(variable.key, { label });
      return;
    }
    const key = freeName(slug(label) || 'custom', variables.filter((v) => v !== variable).map((v) => v.key));
    update({
      variables: variables.map((v) => (v === variable ? { ...v, label, key } : v)),
      themes: themes.map((t) => {
        const { [variable.key]: value, ...rest } = t.values;
        return value === undefined ? t : { ...t, values: { ...rest, [key]: value } };
      }),
    });
  };
  const removeVariable = (key: string) => update({
    variables: variables.filter((v) => v.key !== key),
    themes: themes.map((t) => {
      const { [key]: _gone, ...rest } = t.values;
      return { ...t, values: rest };
    }),
  });

  return (
    <div className="dui-root ui-theme-editor">
      <FormLabel>Themes</FormLabel>
      <div className="ui-theme-editor__tabs"
           role="tablist">
        {themes.map((t) => (
          <button key={t.id}
                  type="button"
                  role="tab"
                  className="ui-theme-editor__tab"
                  aria-selected={t.id === theme.id}
                  data-theme-tab={t.id}
                  title={t.id === settings.defaultTheme ? 'The default theme' : undefined}
                  onClick={() => setPicked(t.id)}>
            {t.label}
            {t.id === settings.defaultTheme ? <span className="ui-theme-editor__default-mark"
                                                    aria-label="default">★</span> : null}
          </button>
        ))}
        <button type="button"
                className="ui-theme-editor__tab ui-theme-editor__tab--add"
                data-action="add-theme"
                title="A new theme, starting as a copy of this one"
                onClick={addTheme}>+ Theme</button>
      </div>
      {/* the theme picked above: its name, light or dark, whether it is the default */}
      <div className="ui-theme-editor__theme">
        <input className="ui-theme-editor__input ui-theme-editor__theme-name"
               value={theme.label}
               aria-label="Theme name"
               data-field="theme.label"
               onChange={(e) => setTheme({ label: e.target.value })} />
        <select className="ui-theme-editor__input ui-theme-editor__scheme"
                aria-label="Light or dark"
                data-field="theme.scheme"
                value={theme.scheme}
                onChange={(e) => setTheme({ scheme: e.target.value === 'dark' ? 'dark' : 'light' })}>
          <option value="light">light</option>
          <option value="dark">dark</option>
        </select>
        <button type="button"
                className="ui-theme-editor__icon-button"
                disabled={themes.length < 2}
                title={themes.length < 2 ? 'The last theme stays' : `Remove the theme ${theme.label}`}
                aria-label={`Remove the theme ${theme.label}`}
                onClick={removeTheme}>×</button>
      </div>
      <label className="ui-theme-editor__flag">
        <input type="radio"
               data-field="defaultTheme"
               checked={settings.defaultTheme === theme.id}
               onChange={() => update({ defaultTheme: theme.id })} />
        <span>The default theme</span>
      </label>
      <label className="ui-theme-editor__flag">
        <input type="checkbox"
               data-field="followSystem"
               checked={settings.followSystem}
               onChange={(e) => update({ followSystem: e.target.checked })} />
        <span>Follow the system: its light or dark picks the theme of that kind</span>
      </label>
      <label className="ui-theme-editor__flag">
        <input type="checkbox"
               data-field="paintPage"
               checked={settings.paintPage !== false}
               onChange={(e) => update({ paintPage: e.target.checked })} />
        <span>The page background follows the theme</span>
      </label>

      <FormLabel>{`Variables — values in «${theme.label}»`}</FormLabel>
      <div className="ui-theme-editor__variables">
        {variables.map((v) => {
          const role = ROLE_KEYS.has(v.key);
          return (
            <div key={v.key}
                 className="ui-theme-editor__variable"
                 data-theme-variable={v.key}>
              {v.kind === 'color' ? (
                <input type="color"
                       className="ui-theme-editor__swatch"
                       aria-label={`${v.label} colour`}
                       value={HEX.test(theme.values[v.key] ?? '') ? theme.values[v.key] : '#000000'}
                       onChange={(e) => setValue(v.key, e.target.value)} />
              ) : (
                <span className="ui-theme-editor__kind"
                      aria-hidden="true">{v.kind === 'font' ? 'Aa' : '#'}</span>
              )}
              <input className="ui-theme-editor__label"
                     value={v.label}
                     aria-label="Variable name"
                     title={v.label}
                     data-field={`variables.${v.key}.label`}
                     onChange={(e) => renameVariable(v, e.target.value)} />
              <input className="ui-theme-editor__input ui-theme-editor__value"
                     value={theme.values[v.key] ?? ''}
                     aria-label={`${v.label} value`}
                     placeholder={v.kind === 'font' ? 'Inter' : v.kind === 'color' ? '#1b1f33' : '0.5rem'}
                     data-field={`values.${v.key}`}
                     onChange={(e) => setValue(v.key, e.target.value)} />
              <button type="button"
                      className="ui-theme-editor__icon-button ui-theme-editor__remove"
                      title={role ? `Remove ${v.label} — the kit falls back to its own look for it` : `Remove ${v.label}`}
                      aria-label={`Remove ${v.label}`}
                      onClick={() => removeVariable(v.key)}>×</button>
              {/* what a style names it by — a role is one every block may read */}
              <span className="ui-theme-editor__key"
                    title={role ? 'Every block may read it' : 'Use it in a style'}>
                {`var(${themeVariable(v.key)})`}
                {role ? <span className="ui-theme-editor__role">role</span> : null}
              </span>
              {role && v.kind !== 'font' ? null : (
                <span className="ui-theme-editor__extra">
                  {role ? null : (
                    <select className="ui-theme-editor__input ui-theme-editor__kind-select"
                            aria-label={`${v.label} kind`}
                            value={v.kind}
                            onChange={(e) => setVariable(v.key, { kind: e.target.value as TThemeVariableKind })}>
                      <option value="color">colour</option>
                      <option value="font">font</option>
                      <option value="value">other value</option>
                    </select>
                  )}
                  {v.kind === 'font' ? (
                    <label className="ui-theme-editor__flag ui-theme-editor__flag--inline">
                      <input type="checkbox"
                             checked={v.google === true}
                             onChange={(e) => setVariable(v.key, { google: e.target.checked })} />
                      <span>Google font</span>
                    </label>
                  ) : null}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <button type="button"
              className="ui-theme-editor__tab ui-theme-editor__tab--add ui-theme-editor__add-variable"
              data-action="add-variable"
              onClick={addVariable}>+ Variable</button>

      {/* technical: how a reader's pick is kept — rarely changed */}
      <BlockInspector tab="other">
        <FormLabel>Remembered as</FormLabel>
        <input className="ui-theme-editor__input ui-theme-editor__wide"
               value={settings.storageKey}
               aria-label="Remembered as"
               data-field="storageKey"
               onChange={(e) => update({ storageKey: slug(e.target.value) || 'site' })} />
        <span className="ui-theme-editor__hint">
          A reader's pick of theme is remembered under this name — the same name on every page
          shares one pick.
        </span>
      </BlockInspector>
    </div>
  );
}

export default defineEditorModule({
  // a theme alone shows nothing: the specimen is its dark theme around a heading and a button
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
