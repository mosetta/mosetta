// Pure immutable mutations for the Theme tile's editor form (adding/removing themes and variables,
// renaming custom variables across all theme variants, and normalizing CSS-safe slugs).
import { THEME_ROLES } from '@mosetta/core/internal';
import type { IThemeVariable } from '@mosetta/core/internal';
import type { IThemeSettings, IThemeVariant } from './themeCommon';

const ROLE_KEYS: ReadonlySet<string> = new Set(THEME_ROLES.map((role) => role.key));

/**
 * Pure immutable operations over `IThemeSettings` used by the theme editor form.
 * Keeps naming rules, role protection, and cross-theme variable key migration testable without React.
 */
export class ThemeEditorModel {
  static isRoleKey(key: string): boolean {
    return ROLE_KEYS.has(key);
  }

  /** Converts author input into a CSS-safe identifier (`Brand blue` -> `brand-blue`). */
  static slug(text: string): string {
    return text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 32);
  }

  /** Picks `base` or the first `<base>-N` suffix not present in `taken`. */
  static freeName(base: string, taken: readonly string[]): string {
    let name = base || 'item';
    for (let i = 2; taken.includes(name); i += 1) name = `${base}-${i}`;
    return name;
  }

  static patchTheme(
    themes: readonly IThemeVariant[],
    themeId: string,
    patch: Partial<IThemeVariant>,
  ): IThemeVariant[] {
    return themes.map((item) => (item.id === themeId ? { ...item, ...patch } : item));
  }

  static setThemeValue(
    themes: readonly IThemeVariant[],
    themeId: string,
    entry: { readonly key: string; readonly value: string },
  ): IThemeVariant[] {
    return themes.map((item) => (item.id === themeId
      ? { ...item, values: { ...item.values, [entry.key]: entry.value } }
      : item));
  }

  static addTheme(
    themes: readonly IThemeVariant[],
    source: IThemeVariant,
  ): { readonly id: string; readonly themes: IThemeVariant[] } {
    const id = ThemeEditorModel.freeName('theme', themes.map((item) => item.id));
    const next: IThemeVariant = { ...source, id, label: `Theme ${themes.length + 1}` };
    return { id, themes: [...themes, next] };
  }

  static removeTheme(
    settings: IThemeSettings,
    themeId: string,
  ): { readonly nextPicked: string; readonly patch: Partial<IThemeSettings> } | null {
    if (settings.themes.length < 2) return null;
    const rest = settings.themes.filter((item) => item.id !== themeId);
    const patch: Partial<IThemeSettings> = {
      themes: rest,
      ...(settings.defaultTheme === themeId ? { defaultTheme: rest[0].id } : {}),
    };
    return { nextPicked: rest[0].id, patch };
  }

  static addVariable(variables: readonly IThemeVariable[]): IThemeVariable[] {
    const key = ThemeEditorModel.freeName('custom', variables.map((item) => item.key));
    return [...variables, { key, label: 'Custom', kind: 'color' }];
  }

  static patchVariable(
    variables: readonly IThemeVariable[],
    key: string,
    patch: Partial<IThemeVariable>,
  ): IThemeVariable[] {
    return variables.map((item) => (item.key === key ? { ...item, ...patch } : item));
  }

  /** Renames a variable; role keys keep their stable CSS name while custom keys migrate values. */
  static renameVariable(
    settings: IThemeSettings,
    variable: IThemeVariable,
    label: string,
  ): Partial<IThemeSettings> {
    if (ROLE_KEYS.has(variable.key)) {
      return { variables: ThemeEditorModel.patchVariable(settings.variables, variable.key, { label }) };
    }
    const taken = settings.variables.filter((item) => item !== variable).map((item) => item.key);
    const key = ThemeEditorModel.freeName(ThemeEditorModel.slug(label) || 'custom', taken);
    return {
      variables: settings.variables.map((item) => (item === variable ? { ...item, label, key } : item)),
      themes: settings.themes.map((item) => {
        const { [variable.key]: value, ...rest } = item.values;
        return value === undefined ? item : { ...item, values: { ...rest, [key]: value } };
      }),
    };
  }

  static removeVariable(settings: IThemeSettings, key: string): Partial<IThemeSettings> {
    return {
      variables: settings.variables.filter((item) => item.key !== key),
      themes: settings.themes.map((item) => {
        const { [key]: _gone, ...rest } = item.values;
        return { ...item, values: rest };
      }),
    };
  }
}
