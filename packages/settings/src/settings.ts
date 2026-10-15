// A BLOCK'S SETTINGS, DESCRIBED: what a block's node may keep in `settings`, written once as a zod
// schema beside the block (`<name>/<name>.settings.ts`, exporting `settings`). The schema is checked
// against the block's own settings type when it compiles, so the two cannot drift; the build turns
// it into JSON Schema and puts it into the block's catalog entry — where an assistant reads what a
// block takes before writing it, and where settings are checked before they are saved. The schema
// is never shipped to a page: nothing a visitor loads imports it.
import { toJSONSchema, z } from 'zod/v4';
import { STYLE_PROPERTIES } from '@mosetta/core';
import type { TStyles, TStyleState } from '@mosetta/core';

export { z };

/** whether two types agree — each assignable to the other (readonly aside) */
export type Agrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * The schema of a block's settings, checked against the block's settings type: a schema that says
 * otherwise than the type does not compile.
 *
 *   export const settings = settingsOf<IHeadingSettings>()(z.object({ … }));
 */
export function settingsOf<TSettings>() {
  return <S extends z.ZodType>(
    schema: S & (Agrees<z.output<S>, TSettings> extends true ? unknown : { 'the schema disagrees with the settings type': z.output<S> }),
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

/** the JSON Schema of a block's settings, as its catalog entry carries it */
export function settingsJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // a schema used twice (a part's styles, the declarations) is written once under $defs
  const { $schema: _dialect, ...json } = toJSONSchema(schema, { reused: 'ref', unrepresentable: 'any' }) as Record<string, unknown>;
  return json;
}
