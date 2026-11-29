import { cleanStyleValue } from './styler';
import {
  cleanThemeSettings,
  systemTheme,
  THEME_ATTRIBUTE,
  THEME_FAMILY_RE,
  THEME_NAME_RE,
  themeChoiceAttribute,
  themeStorageName,
  themeVariable,
} from './themeModel';
import type { IThemeSettings, IThemeVariable, IThemeVariant } from './themeModel';

/** a variable's value as CSS, or null: a font becomes a family with fallbacks, the rest is cleaned */
function cssValue(variable: IThemeVariable, value: unknown): string | null {
  if (variable.kind !== 'font') return cleanStyleValue(value);
  if (typeof value !== 'string' || !THEME_FAMILY_RE.test(value.trim())) return null;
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

function backgroundRule(theme: IThemeVariant): string {
  const bg = cleanStyleValue(theme.values.background);
  return `${bg ? `background-color:${bg};` : ''}color-scheme:${theme.scheme}`;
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
  const rules: string[] = [];
  const appendBoth = (selectorHost: string, selectorPage: string, theme: IThemeVariant): void => {
    rules.push(`${selectorHost}{${declarations(settings, theme)}}`);
    if (settings.paintPage) rules.push(`${selectorPage}{${backgroundRule(theme)}}`);
  };
  appendBoth(host, ':root', fallback);
  if (settings.followSystem) {
    for (const scheme of ['light', 'dark'] as const) {
      const theme = systemTheme(settings, scheme);
      if (!theme || theme === fallback) continue;
      const hostRule = `:root:not([${attr}]) ${host}{${declarations(settings, theme)}}`;
      const pageRule = settings.paintPage ? `:root:not([${attr}]){${backgroundRule(theme)}}` : '';
      rules.push(`@media (prefers-color-scheme:${scheme}){${hostRule}${pageRule}}`);
    }
  }
  // the reader's pick wins over the system's: these come last and weigh as much
  for (const theme of settings.themes) appendBoth(`:root[${attr}="${theme.id}"] ${host}`, `:root[${attr}="${theme.id}"]`, theme);
  return rules.join('\n');
}

/** the one Google Fonts stylesheet the themes' fonts need, or null when they name none */
export function themeFontsHref(raw: unknown): string | null {
  const settings = cleanThemeSettings(raw);
  if (!settings) return null;
  const googleKeys = settings.variables.filter((v) => v.kind === 'font' && v.google).map((v) => v.key);
  const families = [...new Set(settings.themes.flatMap((t) => googleKeys.map((k) => t.values[k]))
    .filter((f): f is string => typeof f === 'string' && THEME_FAMILY_RE.test(f.trim()))
    .map((f) => f.trim()))];
  if (!families.length) return null;
  return `https://fonts.googleapis.com/css2?${families.map((f) => `family=${f.replace(/ /g, '+')}:wght@400;500;600;700`).join('&')}&display=swap`;
}

/** the head script that puts the reader's kept pick on the document root before the body paints */
export function themeChoiceScript(storageKey: string): string {
  if (!THEME_NAME_RE.test(storageKey)) return '';
  return `try{var t=localStorage.getItem(${JSON.stringify(themeStorageName(storageKey))});`
    + `if(t&&/^[a-z][a-z0-9-]{0,31}$/.test(t))document.documentElement.setAttribute(${JSON.stringify(themeChoiceAttribute(storageKey))},t)}catch(e){}`;
}
