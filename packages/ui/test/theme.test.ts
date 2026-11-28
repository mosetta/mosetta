// The theme's DEFAULTS LAYER must not compete with the utilities it exists to be overridden by.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = fs.readFileSync(path.resolve(here, '..', 'css', 'base.css'), 'utf8');

/** the file's rules as (selector, declarations) — comments dropped */
const rules = base
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('}')
  .map((block) => {
    const [selector, body = ''] = block.split('{');
    return { selector: selector.trim(), body: body.trim() };
  })
  .filter((rule) => rule.selector.includes('.dui-root'));

const declares = (body: string) => body.split(';').map((line) => line.trim()).filter(Boolean);

describe('@mosetta/ui theme', () => {
  it('carries the palette on a plain .dui-root — custom properties collide with nothing', () => {
    const palette = rules.filter((rule) => rule.selector === '.dui-root');
    expect(palette, 'the palette lives in one plain block').toHaveLength(1);
    expect(declares(palette[0].body).every((line) => line.startsWith('--')),
      'variables only: anything else here would outweigh a utility on the same element').toBe(true);
  });

  it('states every default through :where, so a utility always wins', () => {
    const competing = rules
      .filter((rule) => rule.selector !== '.dui-root')
      .filter((rule) => !rule.selector.startsWith(':where(.dui-root)'))
      .map((rule) => rule.selector);
    expect(competing, 'a default written with a plain .dui-root outweighs the utilities').toEqual([]);
  });

  it('keeps the reset off element selectors of its own', () => {
    const bare = rules
      .map((rule) => rule.selector)
      .filter((selector) => /:where\(\.dui-root\)\s+[a-z]/.test(selector));
    expect(bare, 'element targets in the reset are wrapped in :where too').toEqual([]);
  });
});
