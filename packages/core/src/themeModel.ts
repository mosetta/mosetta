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

export const THEME_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const THEME_FAMILY_RE = /^[A-Za-z0-9][A-Za-z0-9 ]{0,63}$/;

/** a fresh theme: every role, a light and a dark theme, following the system */
export function defaultThemeSettings(): IThemeSettings {
  const variables = THEME_ROLES.map(({ key, label, kind, google }) => ({ key, label, kind, ...(google ? { google } : {}) }));
  const valuesOf = (scheme: TColorScheme): Record<string, string> => Object.fromEntries(THEME_ROLES.map((r) => [r.key, r[scheme]]));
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

function asObjectList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
}

/** the settings as they may be rendered: known shapes, safe names — whatever else is dropped */
export function cleanThemeSettings(settings: unknown): IThemeSettings | null {
  if (!settings || typeof settings !== 'object') return null;
  const s = settings as Partial<IThemeSettings>;
  const variables = asObjectList(s.variables)
    .filter((v) => typeof v.key === 'string' && THEME_NAME_RE.test(v.key) && ['color', 'font', 'value'].includes(v.kind as string)) as unknown as IThemeVariable[];
  const themes = asObjectList(s.themes)
    .filter((t) => typeof t.id === 'string' && THEME_NAME_RE.test(t.id) && Boolean(t.values) && typeof t.values === 'object') as unknown as IThemeVariant[];
  if (!themes.length) return null;
  const storageKey = typeof s.storageKey === 'string' && THEME_NAME_RE.test(s.storageKey) ? s.storageKey : 'site';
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
