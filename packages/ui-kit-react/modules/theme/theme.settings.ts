// What a theme's node keeps — checked against IThemeSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, z } from '@mosetta/settings';
import type { IThemeSettings } from './themeCommon';

/**
 * A list read as readonly, as the theme's own type keeps its lists. Not `.readonly()`: that writes
 * JSON Schema's `readOnly` — "not to be written" — which these lists are not.
 */
const list = <S extends z.ZodType>(item: S, min?: number) => (min ? z.array(item).min(min) : z.array(item)) as unknown as z.ZodType<readonly z.output<S>[]>;

// the names the theme renders (cleanThemeSettings) — anything else is dropped from the page
const name = () => z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

const variable = z.object({
  key: name().describe('the variable\'s CSS name: the theme sets it as --theme-<key>, which a style reads as "var(--theme-<key>)"; lowercase letters, digits and dashes, starting with a letter. The roles every block reads: background, text, muted, muted-text, primary, primary-text, accent, border, radius, font-body, font-heading'),
  label: z.string().describe('what the editor calls it: "Primary"'),
  kind: z.enum(['color', 'font', 'value']).describe('color — a colour ("#2f5bea"), font — a font family ("Inter"), value — any other CSS value ("0.5rem")'),
  google: z.boolean().optional().describe('for a font: true — fetched from Google Fonts by its family name'),
});

const theme = z.object({
  id: name().describe('the theme\'s name: "light", "dark"; lowercase letters, digits and dashes, starting with a letter'),
  label: z.string().describe('what a theme switch shows the reader: "Dark"'),
  scheme: z.enum(['light', 'dark'])
    .describe('light or dark: how the browser\'s own controls (scrollbars, inputs) look under it, and which of the system\'s modes picks it when the theme follows the system'),
  values: z.record(name(), z.string())
    .describe('each variable\'s value in this theme, by its key: {"primary": "#18181b", "radius": "0.5rem", "font-body": "Inter"}; a font\'s value is its family name'),
});

export const settings = settingsOf<IThemeSettings>()(z.object({
  variables: list(variable).describe('the variables every theme gives a value to — the roles first, then any of the site\'s own'),
  themes: list(theme, 1).describe('the themes, at least one: each gives the variables their values'),
  defaultTheme: name().describe('the id of the theme on when nothing else decides — one of the themes'),
  followSystem: z.boolean().describe('true — the reader\'s system light or dark mode picks the theme of that scheme, unless the reader picked one'),
  storageKey: name().describe('the name the reader\'s pick is kept under in their browser, e.g. "site"; the same name on every page shares one pick'),
  paintPage: z.boolean().optional().describe('true or left out — the page\'s own background follows the theme too; false — only the blocks inside'),
}).describe('A theme: wraps a part of the page — usually all of it, from a prefab — and gives its child blocks the colours, fonts and corner radius of the active theme as CSS variables; a Theme switch inside lets the reader change it'));
