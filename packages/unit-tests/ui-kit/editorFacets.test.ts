// The kits' editor facets as DATA: every preview and variant they declare must stand — ids unique
// in their tree, references to modules that exist, variant names unique, a dock's panels naming
// children it holds. The block's page and the picker mount these trees as they are; a stale one
// (a dock in the slot-era shape) fails there, in front of an author.
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { IBlueprintNode } from '@mosetta/core';
import { parseBlueprintRef } from '@mosetta/core/internal';
import type { IEditorSide } from '../../react/src/utils/definers';

const PACKAGES = path.resolve(__dirname, '../..');
const KITS = [
  { dir: 'ui-kit-react', namespace: '@mosetta/ui-kit-react' },
  { dir: 'blog-kit', namespace: '@mosetta/blog-kit' },
  { dir: 'i18n-kit', namespace: '@mosetta/i18n-kit' },
];

const facets = KITS.flatMap(({ dir, namespace }) => readdirSync(path.join(PACKAGES, dir, 'tiles'))
  .filter((name) => existsSync(path.join(PACKAGES, dir, 'tiles', name, `${name}.editor.tsx`)))
  .map((name) => ({ name, namespace, file: path.join(PACKAGES, dir, 'tiles', name, `${name}.editor.tsx`) })));

/** the components the kits bring, by full reference */
const known = new Set(KITS.flatMap(({ dir, namespace }) => readdirSync(path.join(PACKAGES, dir, 'tiles'))
  .filter((name) => existsSync(path.join(PACKAGES, dir, 'tiles', name, `${name}.component.tsx`)))
  .map((name) => `${namespace}@0.0.1/${name}`)));

function walk(nodes: readonly IBlueprintNode[], visit: (node: IBlueprintNode) => void): void {
  for (const node of nodes) {
    visit(node);
    walk(node.children ?? [], visit);
  }
}

function checkTree(where: string, nodes: readonly IBlueprintNode[]): void {
  const ids = new Set<string>();
  walk(nodes, (node) => {
    expect(ids.has(node.id), `${where}: id ${node.id} once`).toBe(false);
    ids.add(node.id);
    expect(known.has(node.reference), `${where}: ${node.reference} is a module of the kits`).toBe(true);
    const panels = (node.settings as { panels?: readonly { id?: string; child?: string }[] } | undefined)?.panels;
    if (parseBlueprintRef(node.reference)?.tile === 'dock' && panels) {
      const held = new Set((node.children ?? []).map((child) => child.id));
      for (const panel of panels) {
        expect(typeof panel.id, `${where}: a dock panel has an id`).toBe('string');
        expect(held.has(panel.child ?? ''), `${where}: dock panel ${panel.id} names a child it holds`).toBe(true);
      }
    }
  });
}

describe('the editor facets of the kits', () => {
  // Cold Vite transforms share CPU with the other suites; these assertions check metadata, not import speed.
  it.each(facets)('$namespace/$name: its preview and variants stand', async ({ name, namespace, file }) => {
    const facet = (await import(file) as { default: IEditorSide }).default;
    const self = `${namespace}@0.0.1/${name}`;
    if (typeof facet.preview === 'object') checkTree(`${name} preview`, facet.preview.children);
    const names = new Set<string>();
    for (const variant of facet.variants ?? []) {
      expect(variant.name.trim(), `${name}: a variant has a name`).not.toBe('');
      expect(names.has(variant.name), `${name}: variant ${variant.name} once`).toBe(false);
      names.add(variant.name);
      if (variant.children) checkTree(`${name} variant ${variant.name}`, [{ id: '__self', reference: self, children: [...variant.children] }]);
    }
  }, 15_000);
});
