// THE STYLER: what a block lets its users restyle from outside, without touching its code. A
// block names its PARTS — the elements worth styling (`root`, `label`, `cover`…); a node keeps its
// overrides in `settings.styles`: part → state → a set of allowed CSS properties. The block's
// runtime marks each part with one attribute (`useStyler` in @mosetta/react), and the rules below
// are generated per node — so a hover state and a narrow screen work, and the server render
// ships them in the head. This module is pure data: the vocabulary, the cleaning, the CSS.

/**
 * @doc The styler
 *
 * What a block lets its users restyle from outside, without touching its code. A block names
 * its PARTS — the elements worth styling (`root`, `label`, `cover`) — and marks each with one
 * attribute; a node keeps its overrides in the `styles` setting (`STYLES_SETTING`) as part →
 * state → CSS declarations from a fixed vocabulary of properties. `stylerCss(nodeId, styles)`
 * turns a node's overrides into its stylesheet, which the server ships in the page's head, so a
 * hover state and a narrow screen work with no script. In a React block
 * {@link @mosetta/react/hooks/useStyler|useStyler} does the marking and the shipping:
 * `styler.part('root')` spread on an element makes it that part.
 *
 * This module is the vocabulary and the CSS: `STYLE_STATES`, `STYLE_PROPERTIES`,
 * `MOBILE_MAX_WIDTH`; `cleanStyles` and `cleanStyleValue`, which keep only what may enter a
 * stylesheet; `stylePartKey` and `STYLE_ATTRIBUTE`, the attribute a part carries. A block
 * declares its parts in its settings schema with `styles(parts)` of
 * {@link @mosetta/settings/settings#styles-by-part|@mosetta/settings}, so an unknown part or
 * property is reported before it is saved.
 */

/**
 * @topic Parts and states
 *
 * A part is a name of the block's choosing — a letter, then letters and digits (`root`,
 * `coverImage`) — for one element or one kind of element; `root` by convention is the whole
 * block. Its attribute is `data-mosetta-style="<node id>.<part>"` (`STYLE_ATTRIBUTE`,
 * `stylePartKey`): unique on the page, whatever nests inside.
 *
 * A state says when a part's declarations apply (`TStyleState`):
 *
 * | state | applies |
 * |---|---|
 * | `base` | always |
 * | `hover` | under the pointer (`:hover`) |
 * | `current` | on the element carrying `aria-current` — the link to where the reader is: the current page, category or language |
 * | `mobile` | at and below 640 px of viewport width (`MOBILE_MAX_WIDTH`) |
 *
 * A node's `styles` (`TStyles`) is part → state → declarations (`TPartStyles`,
 * `TStyleDeclarations`), the properties in camelCase as the settings store them:
 *
 * ```ts
 * const styles: TStyles = {
 *   root: { base: { padding: '24px', background: 'var(--theme-muted)' }, mobile: { padding: '16px' } },
 *   label: { hover: { textDecoration: 'underline' } },
 * };
 * ```
 */

/**
 * @topic The properties
 *
 * Deliberately not all of CSS — what shapes a block's look (`STYLE_PROPERTIES`, each with its
 * `label`, its `group`, how a form edits it and its `choices`):
 *
 * | group | properties |
 * |---|---|
 * | text | `fontFamily`, `fontSize`, `fontWeight` (300 to 800), `fontStyle`, `lineHeight`, `letterSpacing`, `color`, `textAlign`, `textTransform`, `textDecoration` |
 * | box | `background`, `padding`, `margin`, `width`, `maxWidth`, `height`, `minHeight`, `aspectRatio`, `objectFit` |
 * | border | `border`, `borderRadius`, `boxShadow` |
 * | layout | `display`, `flexDirection`, `flexWrap`, `gap`, `justifyContent`, `alignItems` |
 * | effects | `opacity`, `filter`, `transition` |
 *
 * A value is CSS as text — `24px`, `#111`, `0 8px 24px rgb(0 0 0 / 8%)` — and may name a theme
 * variable, `var(--theme-accent)` ({@link theme#theme-roles|theme roles}); `IStyleVariable` is
 * how a form offers the variables the themes around a block declare.
 */

/**
 * @topic The css it produces
 *
 * `stylerCss(nodeId, styles)` writes a rule per part and state, selecting the part by its
 * attribute with an id-level weight — `:not(#\#)` matches everything and counts as an id — so an
 * override wins over the block's own class-scoped css without `!important`: the user's styling
 * is the last word. `hover` becomes `:hover`, `current` becomes `[aria-current]`, `mobile` wraps
 * the rule in `@media (max-width:640px)`.
 *
 * Everything goes through `cleanStyles` first: an unknown part name, state or property is left
 * out, and so is a value `cleanStyleValue` refuses — one that could end a declaration or a rule
 * or open an at-rule, a comment or markup (`;`, `{`, `}`, `<`, `>`, `@`, a backslash, `/*`),
 * one over 300 characters, or a `url()` that is not an https address. What survives is written
 * as it is.
 */

/**
 * @example A node's styles as a stylesheet
 *
 * ```ts
 * import { stylerCss } from '@mosetta/core';
 *
 * stylerCss('n1', {
 *   root: { base: { padding: '24px' }, hover: { background: 'var(--theme-muted)' }, mobile: { fontSize: '14px' } },
 * });
 * // [data-mosetta-style="n1.root"]:not(#\#){padding:24px}
 * // [data-mosetta-style="n1.root"]:not(#\#):hover{background:var(--theme-muted)}
 * // @media (max-width:640px){[data-mosetta-style="n1.root"]:not(#\#){font-size:14px}}
 * ```
 *
 * The block's element carries `data-mosetta-style="n1.root"` for the rules to land on.
 */

/**
 * @pitfall An override that does nothing
 *
 * A declaration that never shows up has been cleaned away, not misapplied: a property outside
 * the vocabulary (`colour`, `backgroundColor`), a value with a `;` or a `{` in it, an image from
 * an `http://` address. `cleanStyleValue(value)` returns null for a value that will be dropped,
 * and the settings check — {@link @mosetta/settings/check|checking settings} — names an unknown
 * part or property together with the names allowed. Write one value per property —
 * `background: '#fff'`, not
 * `background: '#fff; color: #000'` — and images from https only.
 */

/** the settings key a node keeps its styles under */
export const STYLES_SETTING = 'styles';

/** the attribute a part carries: `<node id>.<part>` — unique on the page, whatever nests inside */
export const STYLE_ATTRIBUTE = 'data-mosetta-style';

/** where a declaration applies: always, under the pointer, on a narrow screen, or on the link to
 *  where the reader is (`aria-current`: the current category, the current language, this page) */
export type TStyleState = 'base' | 'hover' | 'mobile' | 'current';
export const STYLE_STATES: readonly TStyleState[] = ['base', 'hover', 'current', 'mobile'];

/** the width at and below which `mobile` applies */
export const MOBILE_MAX_WIDTH = 640;

export type TStyleGroup = 'text' | 'box' | 'border' | 'layout' | 'effects';

export interface IStyleProperty {
  /** the camelCase name the settings store */
  readonly name: string;
  readonly label: string;
  readonly group: TStyleGroup;
  /** how the form edits it: free text, a colour, or one of a few values */
  readonly input: 'text' | 'color' | 'choice';
  readonly choices?: readonly string[];
  readonly placeholder?: string;
}

/** the properties a user may set — deliberately not all of CSS: what shapes a block's look */
export const STYLE_PROPERTIES: readonly IStyleProperty[] = [
  { name: 'fontFamily', label: 'Font', group: 'text', input: 'text', placeholder: 'var(--theme-font-body)' },
  { name: 'fontSize', label: 'Size', group: 'text', input: 'text', placeholder: '16px' },
  { name: 'fontWeight', label: 'Weight', group: 'text', input: 'choice', choices: ['300', '400', '500', '600', '700', '800'] },
  { name: 'fontStyle', label: 'Slant', group: 'text', input: 'choice', choices: ['normal', 'italic'] },
  { name: 'lineHeight', label: 'Line height', group: 'text', input: 'text', placeholder: '1.5' },
  { name: 'letterSpacing', label: 'Letter spacing', group: 'text', input: 'text', placeholder: '-0.02em' },
  { name: 'color', label: 'Colour', group: 'text', input: 'color' },
  { name: 'textAlign', label: 'Align', group: 'text', input: 'choice', choices: ['left', 'center', 'right'] },
  { name: 'textTransform', label: 'Case', group: 'text', input: 'choice', choices: ['none', 'uppercase', 'lowercase', 'capitalize'] },
  { name: 'textDecoration', label: 'Decoration', group: 'text', input: 'choice', choices: ['none', 'underline'] },
  { name: 'background', label: 'Background', group: 'box', input: 'color' },
  { name: 'padding', label: 'Padding', group: 'box', input: 'text', placeholder: '16px 24px' },
  { name: 'margin', label: 'Margin', group: 'box', input: 'text', placeholder: '0 auto' },
  { name: 'width', label: 'Width', group: 'box', input: 'text', placeholder: '100%' },
  { name: 'maxWidth', label: 'Max width', group: 'box', input: 'text', placeholder: '1200px' },
  { name: 'height', label: 'Height', group: 'box', input: 'text', placeholder: 'auto' },
  { name: 'minHeight', label: 'Min height', group: 'box', input: 'text', placeholder: '400px' },
  { name: 'aspectRatio', label: 'Aspect ratio', group: 'box', input: 'text', placeholder: '16 / 9' },
  { name: 'objectFit', label: 'Fit', group: 'box', input: 'choice', choices: ['cover', 'contain', 'fill'] },
  { name: 'border', label: 'Border', group: 'border', input: 'text', placeholder: '1px solid #e4e4e7' },
  { name: 'borderRadius', label: 'Radius', group: 'border', input: 'text', placeholder: '12px' },
  { name: 'boxShadow', label: 'Shadow', group: 'border', input: 'text', placeholder: '0 8px 24px rgb(0 0 0 / 8%)' },
  { name: 'display', label: 'Display', group: 'layout', input: 'choice', choices: ['block', 'flex', 'grid', 'inline-flex', 'none'] },
  { name: 'flexDirection', label: 'Direction', group: 'layout', input: 'choice', choices: ['row', 'column'] },
  { name: 'flexWrap', label: 'Wrap', group: 'layout', input: 'choice', choices: ['nowrap', 'wrap'] },
  { name: 'gap', label: 'Gap', group: 'layout', input: 'text', placeholder: '16px' },
  { name: 'justifyContent', label: 'Justify', group: 'layout', input: 'choice', choices: ['flex-start', 'center', 'flex-end', 'space-between'] },
  { name: 'alignItems', label: 'Align items', group: 'layout', input: 'choice', choices: ['stretch', 'flex-start', 'center', 'flex-end'] },
  { name: 'opacity', label: 'Opacity', group: 'effects', input: 'text', placeholder: '0.8' },
  { name: 'filter', label: 'Filter', group: 'effects', input: 'text', placeholder: 'blur(24px)' },
  { name: 'transition', label: 'Transition', group: 'effects', input: 'text', placeholder: 'all 150ms ease' },
];

const KNOWN = new Map(STYLE_PROPERTIES.map((p) => [p.name, p]));

/** one state's declarations: property → value */
export type TStyleDeclarations = Readonly<Record<string, string>>;
/** one part's styles: state → declarations */
export type TPartStyles = Readonly<Partial<Record<TStyleState, TStyleDeclarations>>>;
/** a node's styles: part → its styles */
export type TStyles = Readonly<Record<string, TPartStyles>>;

/**
 * A value as it may enter a stylesheet, or null: nothing that ends a declaration or a rule, opens
 * an at-rule, a comment or markup; an image only from an https address.
 */
export function cleanStyleValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 300) return null;
  if (/[;{}<>@\\]|\/\*/.test(v)) return null;
  const urls = v.match(/url\(([^)]*)\)/gi) ?? [];
  if (urls.some((u) => !/^url\(\s*["']?https:\/\//i.test(u))) return null;
  return v;
}

function cleanStateDeclarations(decls: unknown): TStyleDeclarations | null {
  if (!decls || typeof decls !== 'object') return null;
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(decls as Record<string, unknown>)) {
    const v = KNOWN.has(name) ? cleanStyleValue(value) : null;
    if (v !== null) clean[name] = v;
  }
  return Object.keys(clean).length ? clean : null;
}

function cleanPartStyles(states: unknown): TPartStyles | null {
  if (!states || typeof states !== 'object') return null;
  const partOut: Partial<Record<TStyleState, TStyleDeclarations>> = {};
  for (const state of STYLE_STATES) {
    const clean = cleanStateDeclarations((states as Record<string, unknown>)[state]);
    if (clean) partOut[state] = clean;
  }
  return Object.keys(partOut).length ? partOut : null;
}

/** the styles as they may be rendered: known parts shape, known states, known properties, clean values */
export function cleanStyles(styles: unknown): TStyles {
  if (!styles || typeof styles !== 'object' || Array.isArray(styles)) return {};
  const out: Record<string, TPartStyles> = {};
  for (const [part, states] of Object.entries(styles as Record<string, unknown>)) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(part)) continue;
    const partOut = cleanPartStyles(states);
    if (partOut) out[part] = partOut;
  }
  return out;
}

/**
 * A variable a style value may name — `var(--theme-accent)`: what the themes around a block
 * declare, as the styler's form offers them. The value is the one in the theme the author sees.
 */
export interface IStyleVariable {
  /** the custom property: `--theme-accent` */
  readonly name: string;
  readonly label: string;
  readonly kind: 'color' | 'font' | 'value';
  readonly value?: string;
}

/** the value of a part's attribute */
export const stylePartKey = (nodeId: string, part: string): string => `${nodeId}.${part}`;

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const cssString = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const block = (decls: TStyleDeclarations): string => Object.entries(decls).map(([n, v]) => `${kebab(n)}:${v}`).join(';');

/**
 * The stylesheet of one node: a rule per part and state. The selector carries an id-level weight
 * (`:not(#\#)` matches everything and counts as an id), so an override wins over the block's own
 * class-scoped css without `!important` — the user's styling is the last word.
 */
export function stylerCss(nodeId: string, styles: unknown): string {
  // the sheet travels as raw inner html of a <style>: an id that could close it renders nothing
  if (/[<>]/.test(nodeId)) return '';
  const clean = cleanStyles(styles);
  const rules: string[] = [];
  for (const [part, states] of Object.entries(clean)) {
    const selector = `[${STYLE_ATTRIBUTE}="${cssString(stylePartKey(nodeId, part))}"]:not(#\\#)`;
    if (states.base) rules.push(`${selector}{${block(states.base)}}`);
    if (states.hover) rules.push(`${selector}:hover{${block(states.hover)}}`);
    if (states.current) rules.push(`${selector}[aria-current]{${block(states.current)}}`);
    if (states.mobile) rules.push(`@media (max-width:${MOBILE_MAX_WIDTH}px){${selector}{${block(states.mobile)}}}`);
  }
  return rules.join('\n');
}
