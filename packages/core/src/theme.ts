// THEMING: a project's look as CSS variables, defined once and switched as a whole.
//
// A theme block wraps a part of the page (the whole page, from its root): it declares VARIABLES —
// a key and a human name each (`primary` · "Primary") — and THEMES that give every variable a
// value (light, dark, a festive one…). Its element carries the active theme's values as
// `--theme-<key>` custom properties, which every block inside inherits. Blocks never learn which
// theme is on: they read the variables, each with a fallback of its own, and look as they always
// did where no theme is.
//
// The THEME ROLES below are the protocol: variables any block of any library may count on (the
// ui kit's whole palette is built from them). A theme may declare more variables of its own —
// for the styler, for a project's own blocks.
//
// Which theme is on: the one the reader picked (kept in their browser), else — when the theme
// follows the system — the one matching the system's light or dark, else the default. All of it
// is CSS, rendered on the server: the system's choice is a media query, the reader's an attribute
// on the document root that a tiny script in the head sets before the body paints. No flash of
// the wrong theme, no script needed for the system's.
import { cleanStyleValue } from './styler';

export type TThemeVariableKind = 'color' | 'font' | 'value';
export type TColorScheme = 'light' | 'dark';

export interface IThemeVariable {
  /** what the CSS names it: `--theme-<key>` */
  readonly key: string;
  /** what the editor calls it */
  readonly label: string;
  readonly kind: TThemeVariableKind;
  /** a font: fetched from Google Fonts by its family */
  readonly google?: boolean;
}

export interface IThemeVariant {
  readonly id: string;
  readonly label: string;
  /** what the browser's own controls (scrollbars, inputs) should look like under it */
  readonly scheme: TColorScheme;
  /** variable key → value; a font's value is its family */
  readonly values: Readonly<Record<string, string>>;
}

export interface IThemeSettings {
  readonly variables: readonly IThemeVariable[];
  readonly themes: readonly IThemeVariant[];
  /** the theme on when nothing else decides */
  readonly defaultTheme: string;
  /** the system's light or dark picks the theme of that scheme, unless the reader picked one */
  readonly followSystem: boolean;
  /** where the reader's pick is kept — one name per site, so every page shares it */
  readonly storageKey: string;
  /** the page's own background follows the theme too (a theme at the page's root) */
  readonly paintPage?: boolean;
}

interface IThemeRole extends IThemeVariable {
  readonly light: string;
  readonly dark: string;
}

/** the variables every block may count on, with the values a new theme starts from */
export const THEME_ROLES: readonly IThemeRole[] = [
  { key: 'background', label: 'Background', kind: 'color', light: '#ffffff', dark: '#0f0f14' },
  { key: 'text', label: 'Text', kind: 'color', light: '#09090b', dark: '#f4f4f5' },
  { key: 'muted', label: 'Muted surface', kind: 'color', light: '#f4f4f5', dark: '#1d1d24' },
  { key: 'muted-text', label: 'Secondary text', kind: 'color', light: '#71717a', dark: '#a1a1aa' },
  { key: 'primary', label: 'Primary', kind: 'color', light: '#18181b', dark: '#fafafa' },
  { key: 'primary-text', label: 'Text on primary', kind: 'color', light: '#fafafa', dark: '#18181b' },
  { key: 'accent', label: 'Accent', kind: 'color', light: '#2f5bea', dark: '#7c9cff' },
  { key: 'border', label: 'Borders', kind: 'color', light: '#e4e4e7', dark: '#2e2e38' },
  { key: 'radius', label: 'Corner radius', kind: 'value', light: '0.5rem', dark: '0.5rem' },
  { key: 'font-body', label: 'Body font', kind: 'font', google: true, light: 'Inter', dark: 'Inter' },
  { key: 'font-heading', label: 'Heading font', kind: 'font', google: true, light: 'Inter', dark: 'Inter' },
];

/** the custom property a variable lands in */
export const themeVariable = (key: string): string => `--theme-${key}`;

/** where the reader's pick is kept in their browser */
export const themeStorageName = (storageKey: string): string => `mosetta-theme:${storageKey}`;

/** the document root's attribute naming the reader's pick (set before the body paints) */
export const themeChoiceAttribute = (storageKey: string): string => `data-theme-${storageKey}`;

/** the attribute a theme block's element carries: its node id */
export const THEME_ATTRIBUTE = 'data-mosetta-theme';

/** a fresh theme: every role, a light and a dark theme, following the system */
export function defaultThemeSettings(): IThemeSettings {
  const variables = THEME_ROLES.map(({ key, label, kind, google }) => ({ key, label, kind, ...(google ? { google } : {}) }));
  const valuesOf = (scheme: TColorScheme) => Object.fromEntries(THEME_ROLES.map((r) => [r.key, r[scheme]]));
  return {
    variables,
    themes: [
      { id: 'light', label: 'Light', scheme: 'light', values: valuesOf('light') },
      { id: 'dark', label: 'Dark', scheme: 'dark', values: valuesOf('dark') },
    ],
    defaultTheme: 'light',
    followSystem: true,
    storageKey: 'site',
    paintPage: true,
  };
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FAMILY = /^[A-Za-z0-9][A-Za-z0-9 ]{0,63}$/;

/** the settings as they may be rendered: known shapes, safe names — whatever else is dropped */
export function cleanThemeSettings(settings: unknown): IThemeSettings | null {
  if (!settings || typeof settings !== 'object') return null;
  const s = settings as Partial<IThemeSettings>;
  const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
  const variables = list(s.variables)
    .filter((v) => typeof v.key === 'string' && NAME.test(v.key) && ['color', 'font', 'value'].includes(v.kind as string)) as unknown as IThemeVariable[];
  const themes = list(s.themes)
    .filter((t) => typeof t.id === 'string' && NAME.test(t.id) && !!t.values && typeof t.values === 'object') as unknown as IThemeVariant[];
  if (!themes.length) return null;
  const storageKey = typeof s.storageKey === 'string' && NAME.test(s.storageKey) ? s.storageKey : 'site';
  const defaultTheme = themes.some((t) => t.id === s.defaultTheme) ? s.defaultTheme! : themes[0].id;
  return {
    variables,
    themes: themes.map((t) => ({ ...t, label: typeof t.label === 'string' ? t.label : t.id, scheme: t.scheme === 'dark' ? 'dark' : 'light' })),
    defaultTheme,
    followSystem: s.followSystem === true,
    storageKey,
    paintPage: s.paintPage !== false,
  };
}

/** a variable's value as CSS, or null: a font becomes a family with fallbacks, the rest is cleaned */
function cssValue(variable: IThemeVariable, value: unknown): string | null {
  if (variable.kind !== 'font') return cleanStyleValue(value);
  if (typeof value !== 'string' || !FAMILY.test(value.trim())) return null;
  return `"${value.trim()}",ui-sans-serif,system-ui,sans-serif`;
}

function declarations(settings: IThemeSettings, theme: IThemeVariant): string {
  const decls = settings.variables.flatMap((v) => {
    const value = cssValue(v, theme.values[v.key]);
    return value === null ? [] : [`${themeVariable(v.key)}:${value}`];
  });
  // what inherits — text colour and font — inherits from the theme's element too (it renders no box
  // of its own, `display: contents`, yet its children inherit from it): a block that styles nothing
  // reads the theme as well
  const declared = new Set(settings.variables.map((v) => v.key));
  const inherited = [
    ...(declared.has('text') ? [`color:var(${themeVariable('text')})`] : []),
    ...(declared.has('font-body') ? [`font-family:var(${themeVariable('font-body')})`] : []),
  ];
  return [...decls, ...inherited, `color-scheme:${theme.scheme}`].join(';');
}

/** the theme of a scheme the system asks for, when the theme follows the system */
export function systemTheme(settings: IThemeSettings, scheme: TColorScheme): IThemeVariant | null {
  return settings.themes.find((t) => t.scheme === scheme) ?? null;
}

/** which theme is on: the reader's pick, else the system's (when followed), else the default */
export function activeThemeId(settings: IThemeSettings, chosen: string | null, systemScheme: TColorScheme | null): string {
  if (chosen && settings.themes.some((t) => t.id === chosen)) return chosen;
  if (settings.followSystem && systemScheme) {
    const fromSystem = systemTheme(settings, systemScheme);
    if (fromSystem) return fromSystem.id;
  }
  return settings.defaultTheme;
}

/**
 * The stylesheet of one theme block: every theme's variables on its element — the default, the
 * reader's pick by the root attribute, the system's by a media query — and, when it paints the
 * page, the same choice for the page's own background.
 */
export function themeCss(nodeId: string, raw: unknown): string {
  // the sheet travels as raw inner html of a <style>: an id that could close it renders nothing
  if (/[<>"\\]/.test(nodeId)) return '';
  const settings = cleanThemeSettings(raw);
  if (!settings) return '';
  const host = `[${THEME_ATTRIBUTE}="${nodeId}"]`;
  const attr = themeChoiceAttribute(settings.storageKey);
  const byId = new Map(settings.themes.map((t) => [t.id, t]));
  const fallback = byId.get(settings.defaultTheme)!;
  const backgroundOf = (theme: IThemeVariant): string => {
    const bg = cleanStyleValue(theme.values.background);
    return `${bg ? `background-color:${bg};` : ''}color-scheme:${theme.scheme}`;
  };
  const rules: string[] = [];
  const both = (selectorHost: string, selectorPage: string, theme: IThemeVariant) => {
    rules.push(`${selectorHost}{${declarations(settings, theme)}}`);
    if (settings.paintPage) rules.push(`${selectorPage}{${backgroundOf(theme)}}`);
  };
  both(host, ':root', fallback);
  if (settings.followSystem) {
    for (const scheme of ['light', 'dark'] as const) {
      const theme = systemTheme(settings, scheme);
      if (!theme || theme === fallback) continue;
      const hostRule = `:root:not([${attr}]) ${host}{${declarations(settings, theme)}}`;
      const pageRule = settings.paintPage ? `:root:not([${attr}]){${backgroundOf(theme)}}` : '';
      rules.push(`@media (prefers-color-scheme:${scheme}){${hostRule}${pageRule}}`);
    }
  }
  // the reader's pick wins over the system's: these come last and weigh as much
  for (const theme of settings.themes) both(`:root[${attr}="${theme.id}"] ${host}`, `:root[${attr}="${theme.id}"]`, theme);
  return rules.join('\n');
}

/** the one Google Fonts stylesheet the themes' fonts need, or null when they name none */
export function themeFontsHref(raw: unknown): string | null {
  const settings = cleanThemeSettings(raw);
  if (!settings) return null;
  const googleKeys = settings.variables.filter((v) => v.kind === 'font' && v.google).map((v) => v.key);
  const families = [...new Set(settings.themes.flatMap((t) => googleKeys.map((k) => t.values[k]))
    .filter((f): f is string => typeof f === 'string' && FAMILY.test(f.trim()))
    .map((f) => f.trim()))];
  if (!families.length) return null;
  return `https://fonts.googleapis.com/css2?${families.map((f) => `family=${f.replace(/ /g, '+')}:wght@400;500;600;700`).join('&')}&display=swap`;
}

/** the head script that puts the reader's kept pick on the document root before the body paints */
export function themeChoiceScript(storageKey: string): string {
  if (!NAME.test(storageKey)) return '';
  return `try{var t=localStorage.getItem(${JSON.stringify(themeStorageName(storageKey))});`
    + `if(t&&/^[a-z][a-z0-9-]{0,31}$/.test(t))document.documentElement.setAttribute(${JSON.stringify(themeChoiceAttribute(storageKey))},t)}catch(e){}`;
}
