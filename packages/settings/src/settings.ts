// A BLOCK'S SETTINGS, DESCRIBED: what a block's node may keep in `settings`, written once as a zod
// schema beside the block (`<name>/<name>.settings.ts`, exporting `settings`). The schema is checked
// against the block's own settings type when it compiles, so the two cannot drift; the build turns
// it into JSON Schema and puts it into the block's catalog entry — where an assistant reads what a
// block takes before writing it, and where settings are checked before they are saved. The schema
// is never shipped to a page: nothing a visitor loads imports it.
import { toJSONSchema, z } from 'zod/v4';
import { STYLE_PROPERTIES } from '@mosetta/core/internal';
import type { TStyles, TStyleState } from '@mosetta/core';

export { z };
export { defineMigrations } from './migrations';
export type { TSettingsMigrationStep, TSettingsMigrations } from './migrations';

/**
 * @doc Settings schemas
 *
 * A block's settings, described once as a zod schema beside the block and turned by the build
 * into the JSON Schema of the block's catalog entry. The schema lives in `<name>.settings.ts`,
 * exporting `settings`, and is checked against the block's own settings type when it compiles,
 * so the two cannot drift. The JSON Schema is what an assistant reads before writing a block's
 * settings and what settings are checked against before they are saved
 * ({@link check|checking settings}); the zod schema itself is never shipped to a page.
 *
 * `settingsOf<TSettings>()(schema)` ties the schema to the type; `bindable(schema)` marks a
 * setting that may hold a reference to a provider's value instead of a value of its own;
 * `styles(parts)` is the `styles` setting of a block with restylable parts; `settingsJsonSchema`
 * is the conversion the build runs. `z` is zod 4, re-exported so a block needs no dependency of
 * its own. Write a `.describe()` on the schema and on every setting: those words are what a
 * person and a model read in the catalog, and nothing else is.
 */

/**
 * @howto Describe a block's settings
 *
 * 1. Declare the settings type where the block's sides share it — `IHeadingSettings` with the
 *    fields a node keeps, `styles?: TStyles` among them when the block has parts.
 * 2. Beside the block, in `<name>.settings.ts`, export
 *    `settings = settingsOf<IHeadingSettings>()(z.object({ … }))` with one zod field per setting:
 *    `.optional()` where the type has `?`, `z.literal([1, 2])` or `z.enum([…])` where it is a
 *    union of values.
 * 3. Give the object and each field a `.describe()` in plain words: what the setting does, the
 *    values it takes and what each means.
 * 4. Wrap in `bindable()` the settings a translation may stand in for — texts, mostly.
 * 5. For a block with restylable parts, add `styles: styles(PARTS).optional()` — the same parts
 *    list its component marks, see {@link @mosetta/core/styler#parts-and-states|parts and states}.
 * 6. Build. A schema that disagrees with the type does not compile
 *    ({@link #the-schema-disagrees-with-the-type|the schema disagrees with the type}); the JSON
 *    Schema lands in the block's catalog entry on its own.
 */

/**
 * @example A heading's settings
 *
 * ```ts
 * import { bindable, settingsOf, styles, z } from '@mosetta/settings';
 * import type { TStyles } from '@mosetta/core';
 *
 * interface IHeadingSettings {
 *   readonly text: string;
 *   readonly level: 1 | 2 | 3 | 4;
 *   readonly styles?: TStyles;
 * }
 *
 * export const settings = settingsOf<IHeadingSettings>()(z.object({
 *   text: bindable(z.string().describe('the heading\'s words')),
 *   level: z.literal([1, 2, 3, 4]).describe('1 — the page\'s title (one per page), 2 — a section, 3 and 4 — smaller parts'),
 *   styles: styles([{ name: 'root', label: 'Heading' }]).optional(),
 * }).describe('A heading: one line of words at one of four levels'));
 * ```
 *
 * As JSON Schema: `text` is `{ type: 'string', bindable: 'text', description: … }`, `level` is
 * `{ type: 'number', enum: [1, 2, 3, 4], … }`, `required` is `['text', 'level']`,
 * `additionalProperties` is false, and the styles' declarations are one definition under `$defs`,
 * referred to from every state of the one part.
 */

/**
 * @topic Bindable settings
 *
 * A setting wrapped in `bindable(schema, type)` may hold, besides a value of its own, a reference
 * to a value a provider block keeps — a translation kept by the i18n block, say, whose
 * {@link @mosetta/i18n-kit/i18n#references|references} look like `{ "$ref": "i18n/t51" }`. The page
 * resolves it; the block only ever sees the value, so the setting's type stays the value's. The
 * second argument, `'text'` unless given, names the kind of value a provider may supply. In the
 * JSON Schema the setting carries `bindable: "text"`, and the settings check lets a reference
 * through wherever it sees that mark ({@link check#what-is-checked|what is checked}).
 */

/**
 * @topic Styles by part
 *
 * `styles(parts)` is the schema of the `styles` setting for a block whose parts its users may
 * restyle: part → state → CSS declarations, typed as the framework's `TStyles`. `parts` is the
 * block's list of `{ name, label }`; each becomes an optional property described by its label,
 * with the four states (`base`, `hover`, `mobile`, `current`) described in words — "always",
 * "under the pointer", "on a narrow screen", "on the link to where the reader is" — and the
 * declarations as a map whose keys are
 * {@link @mosetta/core/styler#the-properties|the styler's properties} and whose values are CSS
 * text. In the JSON Schema
 * the declarations are written once under `$defs` and referred to from every state of every
 * part.
 */

/**
 * @topic From zod to JSON Schema
 *
 * `settingsJsonSchema(schema)` is zod 4's own conversion with two choices: a schema used in
 * several places is written once under `$defs` and referred to (`reused: 'ref'`), and what JSON
 * Schema cannot say — a transform, a date — becomes an empty schema, anything, rather than an
 * error (`unrepresentable: 'any'`); the `$schema` dialect line is dropped. The rest is zod's: an
 * object lists its `required` fields and allows no others (`additionalProperties: false`),
 * `.optional()` takes a field out of `required`, `.describe()` becomes `description`, `.meta()`
 * adds its keys (how `bindable` travels), a literal list or an enum becomes `enum`, `.min()` and
 * `.max()` become `minimum` and `maximum` or `minLength` and `maxLength`. The checker reads
 * exactly this subset ({@link check#what-is-checked|what is checked}).
 */

/**
 * @pitfall The schema disagrees with the type
 *
 * `settingsOf<T>()(schema)` refuses, at compile time, a schema whose output is not the same type
 * as `T` in both directions: the error names `'the schema disagrees with the settings type'` and
 * shows the schema's output type beside it. Compare that type with `T`: the usual causes are an
 * `.optional()` missing where the type has `?` (or present where it has not), a `z.string()`
 * where the type is a union of literals, a `z.number()` where the type says `1 | 2 | 3`. Fix the
 * one that is wrong — the type, when the schema says what the block really takes.
 */

/**
 * @pitfall Readonly arrays in the settings type
 *
 * `readonly` on an object's fields is nothing to `TAgrees`; a `readonly string[]` is — a mutable
 * array schema disagrees with it, and zod's `.readonly()` is the wrong fix: it writes JSON
 * Schema's `readOnly: true`, "not to be written", and the catalog then marks the setting
 * read-only for whoever writes settings. Cast instead:
 * `z.array(z.string()) as unknown as z.ZodType<readonly string[]>` — the JSON Schema stays a
 * plain array.
 */

/** whether two types agree — each assignable to the other (readonly aside) */
export type TAgrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * The schema of a block's settings, checked against the block's settings type: a schema that says
 * otherwise than the type does not compile.
 *
 *   export const settings = settingsOf<IHeadingSettings>()(z.object({ … }));
 */
export function settingsOf<TSettings>(): <S extends z.ZodType>(
  schema: S & (TAgrees<z.output<S>, TSettings> extends true ? unknown : { 'the schema disagrees with the settings type': z.output<S> }),
) => S {
  return <S extends z.ZodType>(
    schema: S & (TAgrees<z.output<S>, TSettings> extends true ? unknown : { 'the schema disagrees with the settings type': z.output<S> }),
  ): S => schema;
}

/**
 * A setting the person may bind to a value a provider block keeps — a translation of the i18n
 * block, say: besides its own value it may hold a reference (`{"$ref": "i18n/t51"}`), which the
 * page resolves. Its type stays the value's: a block only ever sees the value.
 */
export function bindable<S extends z.ZodType>(schema: S, type = 'text'): S {
  return schema.meta({ bindable: type });
}

const STATES: readonly TStyleState[] = ['base', 'hover', 'mobile', 'current'];
const STATE_WORDS: Record<TStyleState, string> = {
  base: 'always',
  hover: 'under the pointer',
  mobile: 'on a narrow screen',
  current: 'on the link to where the reader is (the current page, category or language)',
};

// partial: a record keyed by an enum is exhaustive in zod 4 — a part sets some properties only
const declarations = z.partialRecord(z.enum(STYLE_PROPERTIES.map((p) => p.name) as [string, ...string[]]), z.string())
  .describe('CSS declarations: camelCase property → CSS value as text ("24px", "#111", "var(--theme-accent)")');

const partStyles = z.object(Object.fromEntries(STATES.map((state) => [state, declarations.optional().describe(STATE_WORDS[state])])))
  .describe('the part\'s declarations by state');

/**
 * The `styles` setting of a block whose PARTS its users may restyle (`useStyler`): part → state →
 * CSS declarations, from the platform's vocabulary of properties.
 */
export function styles(parts: readonly { readonly name: string; readonly label: string }[]): z.ZodType<TStyles> {
  // typed as the blocks' own TStyles: built from a list, the object knows no part names to infer
  return z.object(Object.fromEntries(parts.map((part) => [part.name, partStyles.optional().describe(part.label)])))
    .describe(`style overrides by part — ${parts.map((p) => `${p.name} (${p.label})`).join(', ')}`) as unknown as z.ZodType<TStyles>;
}

/**
 * @topic Settings migrations
 *
 * When a new palette version renames, splits, or changes the type of a setting, export a pure
 * `migrations` map beside `settings` in `<name>.settings.ts` using `defineMigrations`:
 *
 * ```ts
 * import { defineMigrations, settingsOf, z } from '@mosetta/settings';
 *
 * export const settings = settingsOf<ICardSettings>()(z.object({
 *   heading: z.string().describe('Card title'),
 * }));
 *
 * export const migrations = defineMigrations({
 *   '1.1.0': (prev) => ({ ...prev, heading: typeof prev.title === 'string' ? prev.title : 'Card' }),
 * });
 * ```
 *
 * Keys are strict `X.Y.Z` palette versions. Each step must be pure and deterministic with no I/O.
 * During `mosetta push` and mass upgrades, the platform orders all steps matching
 * `fromVersion < step <= toVersion` and runs them sequentially.
 */

/** @internal The JSON Schema of a block's settings, as its catalog entry carries it. */
export function settingsJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // a schema used twice (a part's styles, the declarations) is written once under $defs
  const { $schema: _dialect, ...json } = toJSONSchema(schema, { reused: 'ref', unrepresentable: 'any' }) as Record<string, unknown>;
  return json;
}
