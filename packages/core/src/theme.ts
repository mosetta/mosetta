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

/**
 * @doc Theming
 *
 * A site's look as CSS variables, defined once and switched as a whole. A theme block wraps a
 * part of the page — usually all of it — and declares VARIABLES (a key and a human name each:
 * `primary` · "Primary") and THEMES that give every variable a value (light, dark, a festive
 * one). Its element carries the active theme's values as `--theme-<key>` custom properties,
 * which every block inside inherits. A block never learns which theme is on: it reads the
 * variables, each with a fallback of its own, and looks as it always did where no theme is.
 *
 * `IThemeSettings` is what a theme block keeps — `variables` (`IThemeVariable`), `themes`
 * (`IThemeVariant`), `defaultTheme`, `followSystem`, `storageKey`, `paintPage`; the ui kit's
 * theme block ({@link mosetta-ui/theme}) keeps exactly this. `defaultThemeSettings()` is a fresh
 * one — every role, a light and a dark theme, following the system — and
 * `cleanThemeSettings(raw)` reads whatever a node holds into the shape that may be rendered.
 * Three functions make everything the page needs, all on the server: `themeCss(nodeId, settings)`
 * the stylesheet, `themeFontsHref(settings)` the one Google Fonts link the themes' fonts need,
 * `themeChoiceScript(storageKey)` the head script that applies the reader's kept pick before the
 * body paints. `activeThemeId` is the same choice as a function, for whatever shows or switches
 * the theme — in a React block that is {@link @mosetta/react/hooks/useTheme|useTheme}.
 */

/**
 * @topic Theme roles
 *
 * The roles are the protocol between themes and blocks: variables any block of any library may
 * count on, each with the value a new theme starts from. The ui kit's whole palette is built
 * from them; a theme may declare more variables of its own, for a project's own blocks.
 *
 * | variable | kind | light | dark | label |
 * |---|---|---|---|---|
 * | `--theme-background` | color | `#ffffff` | `#0f0f14` | Background |
 * | `--theme-text` | color | `#09090b` | `#f4f4f5` | Text |
 * | `--theme-muted` | color | `#f4f4f5` | `#1d1d24` | Muted surface |
 * | `--theme-muted-text` | color | `#71717a` | `#a1a1aa` | Secondary text |
 * | `--theme-primary` | color | `#18181b` | `#fafafa` | Primary |
 * | `--theme-primary-text` | color | `#fafafa` | `#18181b` | Text on primary |
 * | `--theme-accent` | color | `#2f5bea` | `#7c9cff` | Accent |
 * | `--theme-border` | color | `#e4e4e7` | `#2e2e38` | Borders |
 * | `--theme-radius` | value | `0.5rem` | `0.5rem` | Corner radius |
 * | `--theme-font-body` | font | Inter | Inter | Body font |
 * | `--theme-font-heading` | font | Inter | Inter | Heading font |
 *
 * `THEME_ROLES` lists them in code (`key`, `label`, `kind`, the `light` and `dark` values);
 * `themeVariable(key)` is the custom property's name. A block reads a role with the light value
 * as its fallback — `color: var(--theme-accent, #2f5bea)` — and so looks right outside any theme
 * too ({@link #a-variable-without-a-fallback|a variable without a fallback}). A style override
 * may name one as well: `var(--theme-accent)` is a value the styler takes
 * ({@link styler#the-properties|the styler's properties}).
 *
 * A font variable's value is a family name; it lands in the CSS as
 * `"Inter",ui-sans-serif,system-ui,sans-serif`, and a variable marked `google` is fetched from
 * Google Fonts by that name (`themeFontsHref`). The theme's element also sets `color` and
 * `font-family` from the `text` and `font-body` variables, so a block that styles nothing reads
 * the theme as well.
 */

/**
 * @topic Variables and themes
 *
 * A variable (`IThemeVariable`) has a `key` — what the CSS names it, `--theme-<key>` — a `label`
 * the editor shows, a `kind` (`color`, `font`, or `value` for any other CSS value) and, for a
 * font, `google`. A theme (`IThemeVariant`) has an `id`, a `label` a theme switch shows the
 * reader, a `scheme` — `light` or `dark`: how the browser's own controls (scrollbars, inputs)
 * look under it, written as `color-scheme`, and which of the system's modes picks it — and
 * `values`, variable key → value.
 *
 * Keys, theme ids and the storage key are NAMES: lowercase letters, digits and dashes, starting
 * with a letter, up to 32 characters. `cleanThemeSettings` keeps only what has that shape — a
 * variable of another kind or a theme with no values is dropped, a missing label falls back to
 * the id, a `defaultTheme` that names no theme falls back to the first, an unusable `storageKey`
 * to `site` — and gives null when no theme is left, so a page never renders a broken theme. When
 * the CSS is written, a value that could break out of a stylesheet is left out
 * (`cleanStyleValue` of {@link styler|the styler}), and so is a font family that is not letters,
 * digits and spaces.
 */

/**
 * @topic Which theme is on
 *
 * The reader's pick, else — when the theme follows the system — the theme whose `scheme` matches
 * the system's light or dark, else the default. `activeThemeId(settings, chosen, systemScheme)`
 * is this rule in code; `systemTheme(settings, scheme)` the theme of a scheme.
 *
 * All of it is CSS, rendered on the server by `themeCss`:
 *
 * - the default theme's variables on the theme's element — `[data-mosetta-theme="<node id>"]`
 *   (`THEME_ATTRIBUTE`) — and, when `paintPage` is on, its background on `:root`;
 * - with `followSystem`, the other scheme's theme under `@media (prefers-color-scheme: …)`, as
 *   long as the root carries no pick;
 * - every theme once more under the root attribute that names it,
 *   `:root[data-theme-<storageKey>="<id>"]` (`themeChoiceAttribute`) — last, so the pick wins.
 *
 * The pick itself lives in the reader's browser under `mosetta-theme:<storageKey>`
 * (`themeStorageName`); `themeChoiceScript(storageKey)` is the few lines for the head that copy
 * it onto the document root before the body paints — no flash of the wrong theme, and no script
 * at all for the system's choice. One `storageKey` per site, so every page shares the pick; a
 * theme switch inside the theme ({@link mosetta-ui/themeSwitch}) changes it.
 */

/**
 * @example The head of a themed page
 *
 * ```ts
 * import { defaultThemeSettings, themeChoiceScript, themeCss, themeFontsHref } from '@mosetta/core';
 *
 * const settings = defaultThemeSettings(); // light and dark, following the system, key 'site'
 *
 * themeCss('t1', settings);
 * // [data-mosetta-theme="t1"]{--theme-background:#ffffff;--theme-text:#09090b;…;color-scheme:light}
 * // :root{background-color:#ffffff;color-scheme:light}
 * // @media (prefers-color-scheme:dark){:root:not([data-theme-site]) [data-mosetta-theme="t1"]{…}…}
 * // :root[data-theme-site="light"] [data-mosetta-theme="t1"]{…}
 * // :root[data-theme-site="dark"] [data-mosetta-theme="t1"]{…}
 *
 * themeFontsHref(settings);  // 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap'
 * themeChoiceScript('site'); // 'try{var t=localStorage.getItem("mosetta-theme:site");…}catch(e){}'
 * ```
 *
 * A theme block puts the three into the page's head — a `<style>`, a `<link rel="stylesheet">`,
 * a `<script>` — and its own element carries `data-mosetta-theme="t1"`.
 */

/**
 * @pitfall A variable without a fallback
 *
 * `color: var(--theme-accent)` is nothing where no theme is — a page without a theme block, a
 * block shown on its own: the declaration counts as invalid and the property takes its
 * inherited or initial value, the browser's own. Give every variable the role's light value as
 * its fallback, `var(--theme-accent, #2f5bea)`, and the block looks right with a theme and
 * without one.
 */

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
