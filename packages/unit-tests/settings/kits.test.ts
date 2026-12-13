// Every block of the platform's kits describes its settings — and what the block itself starts a
// node with (its defaults) and shows as its variants fits that description: a schema stricter than
// the block, or looser than its form, would tell an assistant wrong.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { settingsJsonSchema } from '../../settings/src/settings';
import type { z } from '../../settings/src/settings';
import { checkSettings } from '../../settings/src/check';
import { installedKits } from '../ui-kit/installedKits';

const blocks = installedKits.flatMap(({ kit, tiles }) => fs.readdirSync(tiles)
  .filter((name) => fs.existsSync(path.join(tiles, name, `${name}.component.tsx`)))
  .map((name) => ({ kit, name, dir: path.join(tiles, name) })));

interface IComponent { readonly default: { defaultSettings(): Record<string, unknown> } }
interface IEditor { readonly default: { variants?: readonly { name: string; settings?: Record<string, unknown> }[] } }

describe('the kits\' blocks describe their settings', () => {
  // Cold Vite transforms share CPU with the other suites; these assertions check metadata, not import speed.
  it.each(blocks.map((b) => [`${b.kit}/${b.name}`, b] as const))('%s: its defaults and variants fit its schema', async (_, block) => {
    const file = path.join(block.dir, `${block.name}.settings.ts`);
    expect(fs.existsSync(file), `${block.name}.settings.ts beside the block`).toBe(true);
    const { settings } = await import(file) as { settings: z.ZodType };
    const schema = settingsJsonSchema(settings);
    expect(typeof schema.description, 'it says what the block is').toBe('string');

    const component = await import(path.join(block.dir, `${block.name}.component.tsx`)) as IComponent;
    const defaults = component.default.defaultSettings();
    expect(checkSettings(schema, defaults), 'its defaults').toEqual([]);
    const editorFile = path.join(block.dir, `${block.name}.editor.tsx`);
    if (!fs.existsSync(editorFile)) return;
    const editor = await import(editorFile) as IEditor;
    for (const variant of editor.default.variants ?? []) {
      expect(checkSettings(schema, { ...defaults, ...variant.settings }), `the variant ${variant.name}`).toEqual([]);
    }
  }, 15_000);
});

it('rejects invalid limits and overly long text across combined palette constraints', () => {
  const schema = {
    type: 'object',
    properties: {
      limit: { allOf: [{ type: 'number', minimum: 1 }, { type: 'number', maximum: 50 }] },
      label: { type: 'string', maxLength: 4 },
    },
  };
  expect(checkSettings(schema, { limit: 1, label: 'Blog' })).toEqual([]);
  expect(checkSettings(schema, { limit: 0, label: 'Posts' }).map(({ path }) => path)).toEqual(['limit', 'label']);
  expect(checkSettings(schema, { limit: 51 })).toMatchObject([{ path: 'limit' }]);
});
