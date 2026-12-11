// SETTINGS, CHECKED against the JSON Schema a block's catalog entry carries — wherever settings are
// written (an assistant's edit, the editor's form), with no zod: the part of JSON Schema the
// settings schemas use (types, enums and consts, objects with their properties, records, arrays,
// unions, local references). A setting the person may bind (`bindable`) also takes a reference to a
// provider's value (`{"$ref": "i18n/t51"}`). Each issue names where it is and what is wrong, in
// words a model or a person can act on.

/**
 * @doc Checking settings
 *
 * Settings checked against the JSON Schema a block's catalog entry carries — wherever settings
 * are written, with no zod and no dependency: an assistant's edit, an editor's form, a build.
 * `checkSettings(schema, settings)` gives a list of issues (`ISettingsIssue`), each saying where
 * (`path`, dotted into the settings: `styles.root.base`), what is wrong (`message`, in words a
 * person or a model can act on) and of which `kind`: `unknown` — a setting the block does not
 * have (it can go), `missing` — one it needs and lacks, `value` — one it does not take. An empty
 * list is settings that fit.
 *
 * For a whole page, `blockSchemas(entries)` finds each block's schema in the catalog,
 * `treeSettingsIssues(root, schemaOf)` checks every block of a tree, `nodeSettingsIssues` one
 * node, and `settingsIssueLine` writes an issue as one line. The schemas themselves come from
 * {@link settings|settings schemas}.
 */

/**
 * @topic What is checked
 *
 * The part of JSON Schema the settings schemas use:
 *
 * | keyword | checked as |
 * |---|---|
 * | `type` | the value's kind; an integer fits `number` |
 * | `enum`, `const` | one of the values, the value — compared as JSON |
 * | `anyOf`, `oneOf` | fits when any option fits; otherwise the closest option speaks ({@link #issues|issues}) |
 * | `allOf`, `not` | every part; not the one named |
 * | `minLength`, `maxLength`, `pattern` | a string's length and form — a pattern that fails says "is not in the form this setting takes", and the setting's description says which form |
 * | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` | a number's range |
 * | `minItems`, `maxItems`, `items` | an array's length, then each item |
 * | `properties`, `required`, `additionalProperties`, `propertyNames` | an object's fields: the known ones by their schemas, the required ones present, the others refused (`false`), checked by one schema, or checked by the names allowed |
 * | `$ref` | a local reference (`#/$defs/…`), followed |
 *
 * A setting marked `bindable` ({@link settings#bindable-settings|bindable settings}) takes a reference,
 * `{ "$ref": "i18n/t51" }`, in place of a value and is then not checked further; anywhere else a
 * reference is a value that does not fit. Anything not in the table — a `format`, a
 * `uniqueItems` — is not checked.
 */

/**
 * @topic Issues
 *
 * One issue per thing wrong, where it is, in the order the settings hold them. The messages are
 * sentences about the setting, meant to be read with the path in front:
 *
 * | kind | message |
 * |---|---|
 * | `missing` | `title: is required` |
 * | `value` | `columns: must be one of 1, 2, 3, not 4`; `title: must be string (or a reference like {"$ref": "i18n/t1"}), not integer 42`; `items: must have at most 3 items` |
 * | `unknown` | `badge: is no setting here — there are: title, columns, tone`; `styles.root.base.colour: is not a name allowed here: fontFamily, fontSize, …` |
 *
 * Where a value fits none of a union's options, the closest option speaks — one the value is at
 * least of the kind of, and of those the one that went wrong the least — so `{ width: 3 }`
 * against a union of `'auto'` and `{ width, height }` says `size.height: is required`, not that
 * it is not `'auto'`.
 */

/**
 * @topic A page against its catalog
 *
 * `blockSchemas(entries)` takes the catalog's entries (`ICatalogSettingsEntry`: an `id`, the
 * `reference` parts, the `settings` schema when the block describes its settings) and gives a
 * function from a node's reference to its schema (`IBlockSchema`): the block's own version's,
 * when that version describes its settings; else the newest version's of the same block that
 * does (`own: false`, so an issue can say which version checked it); else null, and the node is
 * not checked at all — a block that describes nothing is never wrong.
 *
 * `treeSettingsIssues(root, schemaOf)` walks every node under the root — the root itself, the
 * page, is no block — and gives `INodeSettingsIssue`s: the issue with the node's `id`, its
 * `reference` and `by`, the version that checked it when not its own. `settingsIssueLine` puts
 * one in a line: `b (kit/card) › columns: must be one of 1, 2, 3, not 9 (checked by version
 * 0.0.10)`.
 */

/**
 * @example Checking a card's settings
 *
 * ```ts
 * import { checkSettings } from '@mosetta/settings/check';
 *
 * // the JSON Schema of the block's catalog entry — what settingsJsonSchema made at build time
 * const card = {
 *   type: 'object',
 *   properties: {
 *     title: { type: 'string', bindable: 'text' },
 *     columns: { type: 'number', enum: [1, 2, 3] },
 *     tone: { type: 'string', enum: ['plain', 'accent'] },
 *   },
 *   required: ['title', 'columns'],
 *   additionalProperties: false,
 * };
 *
 * checkSettings(card, { title: { $ref: 'i18n/t51' }, columns: 2 });
 * // [] — a bound title fits
 *
 * checkSettings(card, { columns: 4, badge: 'New', tone: 'loud' });
 * // [{ kind: 'missing', path: 'title', message: 'is required' },
 * //  { kind: 'value', path: 'columns', message: 'must be one of 1, 2, 3, not 4' },
 * //  { kind: 'unknown', path: 'badge', message: 'is no setting here — there are: title, columns, tone' },
 * //  { kind: 'value', path: 'tone', message: 'must be one of "plain", "accent", not "loud"' }]
 * ```
 */

/**
 * @topic Schema diffs and settings migrations
 *
 * `diffSettingsSchemas(previous, next)` compares two settings JSON Schemas and reports breaking
 * changes (`field_removed`, `field_added_required`, `type_changed`, `enum_narrowed`,
 * `constraint_tightened`) separately from additive changes (`field_added_optional`,
 * `enum_widened`). `runSettingsMigrations({ migrations, settings, fromVersion, toVersion })` runs
 * the pure migration chain exported by a tile's `<name>.settings.ts` in ascending semver order
 * (`fromVersion < step <= toVersion`), and `validateMigrationsMap(migrations)` checks that every
 * key is a strict `X.Y.Z` version mapped to a function.
 */

export { checkSettings } from './schemaCheck';
export type { ISettingsIssue } from './schemaCheck';
export { blockSchemas, nodeSettingsIssues, settingsIssueLine, treeSettingsIssues } from './catalogCheck';
export type { IBlockSchema, ICatalogSettingsEntry, INodeSettingsIssue, ISettingsNode, TBlockSchemaOf } from './catalogCheck';
export { defineMigrations, runSettingsMigrations, selectMigrationSteps, validateMigrationsMap } from './migrations';
export type { IMigrationRunOptions, TMigrationRunResult, TSettingsMigrationStep, TSettingsMigrations } from './migrations';
export { diffSettingsSchemas } from './schemaDiff';
export { synthesizeSampleFromSchema } from './schemaSample';
export type { ISchemaDiffChange, ISchemaDiffResult, TSchemaChangeKind } from './schemaDiff';
