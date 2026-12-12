// Sub-components of the Theme tile's editor form: theme tabs, theme behavior flags,
// and individual variable editor rows.
import { ReactElement } from 'react';
import { themeVariable } from '@mosetta/core/internal';
import type { IThemeVariable, TThemeVariableKind } from '@mosetta/core/internal';
import type { IThemeSettings, IThemeVariant } from './themeCommon';
import { ThemeEditorModel } from './themeEditorModel';

const HEX = /^#[0-9a-f]{6}$/i;

export interface IThemeTabsProps {
  readonly themes: readonly IThemeVariant[];
  readonly activeId: string;
  readonly defaultTheme: string;
  readonly onPick: (id: string) => void;
  readonly onAdd: () => void;
}

export function ThemeTabs({ themes, activeId, defaultTheme, onPick, onAdd }: IThemeTabsProps): ReactElement {
  return (
    <div className="ui-theme-editor__tabs"
         role="tablist">
      {themes.map((t) => (
        <button key={t.id}
                type="button"
                role="tab"
                className="ui-theme-editor__tab"
                aria-selected={t.id === activeId}
                data-theme-tab={t.id}
                title={t.id === defaultTheme ? 'The default theme' : undefined}
                onClick={() => onPick(t.id)}>
          {t.label}
          {t.id === defaultTheme ? (
            <span className="ui-theme-editor__default-mark"
                  aria-label="default">★</span>
          ) : null}
        </button>
      ))}
      <button type="button"
              className="ui-theme-editor__tab ui-theme-editor__tab--add"
              data-action="add-theme"
              title="A new theme, starting as a copy of this one"
              onClick={onAdd}>+ Theme</button>
    </div>
  );
}

export interface IThemeVariableRowProps {
  readonly variable: IThemeVariable;
  readonly value: string;
  readonly onSetValue: (value: string) => void;
  readonly onRename: (label: string) => void;
  readonly onPatch: (patch: Partial<IThemeVariable>) => void;
  readonly onRemove: () => void;
}

export function ThemeVariableRow({
  variable,
  value,
  onSetValue,
  onRename,
  onPatch,
  onRemove,
}: IThemeVariableRowProps): ReactElement {
  const role = ThemeEditorModel.isRoleKey(variable.key);
  const placeholder = variable.kind === 'font' ? 'Inter' : variable.kind === 'color' ? '#1b1f33' : '0.5rem';
  return (
    <div className="ui-theme-editor__variable"
         data-theme-variable={variable.key}>
      {variable.kind === 'color' ? (
        <input type="color"
               className="ui-theme-editor__swatch"
               aria-label={`${variable.label} colour`}
               value={HEX.test(value) ? value : '#000000'}
               onChange={(e) => onSetValue(e.target.value)} />
      ) : (
        <span className="ui-theme-editor__kind"
              aria-hidden="true">{variable.kind === 'font' ? 'Aa' : '#'}</span>
      )}
      <input className="ui-theme-editor__label"
             value={variable.label}
             aria-label="Variable name"
             title={variable.label}
             data-field={`variables.${variable.key}.label`}
             onChange={(e) => onRename(e.target.value)} />
      <input className="ui-theme-editor__input ui-theme-editor__value"
             value={value}
             aria-label={`${variable.label} value`}
             placeholder={placeholder}
             data-field={`values.${variable.key}`}
             onChange={(e) => onSetValue(e.target.value)} />
      <button type="button"
              className="ui-theme-editor__icon-button ui-theme-editor__remove"
              title={role ? `Remove ${variable.label} — the kit falls back to its own look for it` : `Remove ${variable.label}`}
              aria-label={`Remove ${variable.label}`}
              onClick={onRemove}>×</button>
      <span className="ui-theme-editor__key"
            title={role ? 'Every block may read it' : 'Use it in a style'}>
        {`var(${themeVariable(variable.key)})`}
        {role ? <span className="ui-theme-editor__role">role</span> : null}
      </span>
      {role && variable.kind !== 'font' ? null : (
        <span className="ui-theme-editor__extra">
          {role ? null : (
            <select className="ui-theme-editor__input ui-theme-editor__kind-select"
                    aria-label={`${variable.label} kind`}
                    value={variable.kind}
                    onChange={(e) => onPatch({ kind: e.target.value as TThemeVariableKind })}>
              <option value="color">colour</option>
              <option value="font">font</option>
              <option value="value">other value</option>
            </select>
          )}
          {variable.kind === 'font' ? (
            <label className="ui-theme-editor__flag ui-theme-editor__flag--inline">
              <input type="checkbox"
                     checked={variable.google === true}
                     onChange={(e) => onPatch({ google: e.target.checked })} />
              <span>Google font</span>
            </label>
          ) : null}
        </span>
      )}
    </div>
  );
}

export interface IThemeFlagsProps {
  readonly settings: IThemeSettings;
  readonly themeId: string;
  readonly onUpdate: (patch: Partial<IThemeSettings>) => void;
}

export function ThemeFlags({ settings, themeId, onUpdate }: IThemeFlagsProps): ReactElement {
  return (
    <>
      <label className="ui-theme-editor__flag">
        <input type="radio"
               data-field="defaultTheme"
               checked={settings.defaultTheme === themeId}
               onChange={() => onUpdate({ defaultTheme: themeId })} />
        <span>The default theme</span>
      </label>
      <label className="ui-theme-editor__flag">
        <input type="checkbox"
               data-field="followSystem"
               checked={settings.followSystem}
               onChange={(e) => onUpdate({ followSystem: e.target.checked })} />
        <span>Follow the system: its light or dark picks the theme of that kind</span>
      </label>
      <label className="ui-theme-editor__flag">
        <input type="checkbox"
               data-field="paintPage"
               checked={settings.paintPage !== false}
               onChange={(e) => onUpdate({ paintPage: e.target.checked })} />
        <span>The page background follows the theme</span>
      </label>
    </>
  );
}
