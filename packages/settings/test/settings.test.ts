// A block's settings, described: a zod schema beside the block becomes the JSON Schema of its
// catalog entry — what each setting does, which values it takes, which may hold a reference to a
// translation, the parts its styles address — and settings are checked against it with no zod, in
// words a model or a person can act on.
import { describe, expect, it } from 'vitest';
import { bindable, settingsJsonSchema, styles, z } from '../src/settings';
import { blockSchemas, checkSettings, settingsIssueLine, treeSettingsIssues } from '../src/check';

const card = settingsJsonSchema(z.object({
  title: bindable(z.string().describe('the card\'s title')),
  columns: z.literal([1, 2, 3]).describe('how many columns'),
  tone: z.enum(['plain', 'accent']).optional(),
  items: z.array(z.object({ label: z.string(), href: z.string().optional() })).max(3).optional(),
  styles: styles([{ name: 'root', label: 'Card' }, { name: 'title', label: 'Title' }]).optional(),
}).describe('A card'));

describe('a block\'s settings schema', () => {
  it('JSON Schema with what each setting is, the bindable ones marked, styles by part and state written once', () => {
    expect(card).toMatchObject({
      description: 'A card',
      type: 'object',
      required: ['title', 'columns'],
      additionalProperties: false,
      properties: {
        title: { type: 'string', bindable: 'text', description: 'the card\'s title' },
        columns: { enum: [1, 2, 3], description: 'how many columns' },
        styles: { description: 'style overrides by part — root (Card), title (Title)', properties: { root: { description: 'Card' }, title: { description: 'Title' } } },
      },
    });
    expect(card).not.toHaveProperty('$schema');
    // the declarations of a part's state are one definition, referred to from every state of every part
    expect(JSON.stringify(card).match(/"fontSize"/g)).toHaveLength(1);
  });
});

describe('settings, checked', () => {
  it('nothing to say about settings that fit — a bindable setting may hold a reference instead', () => {
    expect(checkSettings(card, { title: 'Pro', columns: 2 })).toEqual([]);
    expect(checkSettings(card, { title: { $ref: 'i18n/t51' }, columns: 3, tone: 'accent', items: [{ label: 'Docs', href: '/docs' }] })).toEqual([]);
    expect(checkSettings(card, { title: 'Pro', columns: 1, styles: { root: { base: { padding: '24px' }, hover: { boxShadow: '0 1px 2px #0003' } } } })).toEqual([]);
  });

  it('what does not fit, by where it is: a missing setting, a wrong value, a setting that is none, a part and a CSS property that are none', () => {
    expect(checkSettings(card, { columns: 4, badge: 'New', tone: 'loud', styles: { root: { base: { colour: 'red' } }, label: {} } })).toEqual([
      { kind: 'missing', path: 'title', message: 'is required' },
      { kind: 'value', path: 'columns', message: 'must be one of 1, 2, 3, not 4' },
      { kind: 'unknown', path: 'badge', message: 'is no setting here — there are: title, columns, tone, items, styles' },
      { kind: 'value', path: 'tone', message: 'must be one of "plain", "accent", not "loud"' },
      { kind: 'unknown', path: 'styles.root.base.colour', message: expect.stringMatching(/^is not a name allowed here: fontFamily, fontSize, .*color/) as string },
      { kind: 'unknown', path: 'styles.label', message: 'is no setting here — there are: root, title' },
    ]);
  });

  it('types, arrays and their items; a reference where none may be', () => {
    expect(checkSettings(card, { title: 42, columns: '2', items: [{ label: 'a' }, { label: 'b' }, { label: 'c' }, { href: 1 }] })).toEqual([
      { kind: 'value', path: 'title', message: 'must be string (or a reference like {"$ref": "i18n/t1"}), not integer 42' },
      { kind: 'value', path: 'columns', message: 'must be one of 1, 2, 3, not "2"' },
      { kind: 'value', path: 'items', message: 'must have at most 3 items' },
      { kind: 'missing', path: 'items.3.label', message: 'is required' },
      { kind: 'value', path: 'items.3.href', message: 'must be string, not integer 1' },
    ]);
    expect(checkSettings(card, { title: 'x', columns: { $ref: 'i18n/t2' } })).toEqual([{ kind: 'value', path: 'columns', message: 'must be one of 1, 2, 3, not {"$ref":"i18n/t2"}' }]);
  });

  it('a union speaks through the option that went wrong the least', () => {
    const either = settingsJsonSchema(z.object({ size: z.union([z.literal('auto'), z.object({ width: z.number(), height: z.number() })]) }));
    expect(checkSettings(either, { size: 'auto' })).toEqual([]);
    expect(checkSettings(either, { size: { width: 3 } })).toEqual([{ kind: 'missing', path: 'size.height', message: 'is required' }]);
  });
});

describe('a page\'s blocks against the catalog', () => {
  const entry = (version: string, settings?: Record<string, unknown>, pkg = 'kit', name = 'card') => ({
    id: `${pkg}@${version}/${name}/component`,
    reference: { namespace: pkg, name, type: 'component', version },
    ...(settings ? { settings } : {}),
  });
  const schemaOf = blockSchemas([
    entry('0.0.1'),
    entry('0.0.10', card),
    entry('0.0.9', settingsJsonSchema(z.object({}))),
    entry('1.2.0', card, '@acme/ui', 'forms/card'),
  ]);

  it('a block is checked by its own version\'s schema, else by the newest version\'s that has one, else not at all', () => {
    expect(schemaOf('kit@0.0.10/card/component')).toEqual({ schema: card, version: '0.0.10', own: true });
    expect(schemaOf('kit@0.0.10/card'), 'shorthand blueprint ref resolves own schema').toEqual({ schema: card, version: '0.0.10', own: true });
    expect(schemaOf('@acme/ui@1.2.0/forms/card')).toEqual({ schema: card, version: '1.2.0', own: true });
    expect(schemaOf('@acme/ui@1.0.0/forms/card')).toMatchObject({ schema: card, version: '1.2.0', own: false });
    expect(schemaOf('kit@0.0.1/card/component'), '0.0.10 is newer than 0.0.9').toMatchObject({ schema: card, version: '0.0.10', own: false });
    expect(schemaOf('kit@0.0.1/list/component')).toBeNull();
  });

  it('every block under the page, its root aside, in a line each', () => {
    const page = { id: 'home', reference: 'kit@1.0.0/page/component', settings: { versions: {} }, children: [
      { id: 'a', reference: 'kit@0.0.10/card/component', settings: { title: 'Pro', columns: 2 }, children: [
        { id: 'b', reference: 'kit@0.0.1/card/component', settings: { title: 'Team', columns: 9 } },
      ] },
      { id: 'c', reference: 'kit@0.0.1/list/component', settings: { anything: true } },
    ] };
    expect(treeSettingsIssues(page, schemaOf).map(settingsIssueLine)).toEqual([
      'b (kit/card) › columns: must be one of 1, 2, 3, not 9 (checked by version 0.0.10)',
    ]);
  });

  it('orders stable releases above prereleases when picking the newest fallback schema', () => {
    const preVsStable = blockSchemas([
      entry('1.0.0-alpha.1', settingsJsonSchema(z.object({})), '@acme/pre', 'box'),
      entry('1.0.0', card, '@acme/pre', 'box'),
    ]);
    expect(preVsStable('@acme/pre@0.9.0/box')).toEqual({ schema: card, version: '1.0.0', own: false });

    const preOrder = blockSchemas([
      entry('1.0.0-beta.2', settingsJsonSchema(z.object({})), '@acme/pre', 'box'),
      entry('1.0.0-beta.11', card, '@acme/pre', 'box'),
    ]);
    expect(preOrder('@acme/pre@0.9.0/box')).toEqual({ schema: card, version: '1.0.0-beta.11', own: false });
  });
});
