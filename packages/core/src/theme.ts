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
 * theme block ({@link @mosetta/ui-kit-react/theme}) keeps exactly this. `defaultThemeSettings()` is a fresh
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
 * theme switch inside the theme ({@link @mosetta/ui-kit-react/themeSwitch}) changes it.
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

export {
  activeThemeId,
  cleanThemeSettings,
  defaultThemeSettings,
  systemTheme,
  THEME_ATTRIBUTE,
  THEME_ROLES,
  themeChoiceAttribute,
  themeStorageName,
  themeVariable,
} from './themeModel';
export type {
  IThemeSettings,
  IThemeVariable,
  IThemeVariant,
  TColorScheme,
  TThemeVariableKind,
} from './themeModel';
export { themeChoiceScript, themeCss, themeFontsHref } from './themeCss';
