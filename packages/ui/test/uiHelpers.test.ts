import { describe, expect, it } from 'vitest';
import { STYLE_PROPERTIES } from '@mosetta/core/internal';
import type { IStyleVariable } from '@mosetta/core';
import { ClassNames } from '../src/cn';
import { StyleVariants } from '../src/variants';
import { StylerModel } from '../src/stylerModel';
import { MosaicPattern } from '../src/components/mosaic';

describe('ClassNames and StyleVariants', () => {
  it('joins strings, numbers, nested arrays, and truthy object flags', () => {
    expect(ClassNames.join('a', false, null, undefined, 0, ['b', { c: true, d: false }])).toBe('a 0 b c');
    expect(ClassNames.join('x', { y: true })).toBe('x y');
  });

  it('builds variant class strings with defaults and caller className last', () => {
    const builder = StyleVariants.create({
      base: 'base',
      variants: {
        tone: { primary: 'p', muted: 'm' },
        size: { sm: 's', lg: 'l' },
      },
      defaultVariants: { tone: 'primary', size: 'sm' },
    });
    expect(builder()).toBe('base p s');
    expect(builder({ tone: 'muted', className: 'extra' })).toBe('base m s extra');
    expect(StyleVariants.create({ base: 'b', variants: { k: { on: 'o' } } })({ k: 'on' })).toBe('b o');
  });
});

describe('StylerModel', () => {
  const vars: readonly IStyleVariable[] = [
    { name: '--theme-accent', label: 'Accent', kind: 'color', value: '#2f5bea' },
    { name: '--theme-sans', label: 'Sans', kind: 'font', value: 'Inter' },
    { name: '--theme-radius', label: 'Radius', kind: 'value', value: '8px' },
  ];

  it('maps style properties to compatible theme variable kinds and matches var(--name)', () => {
    const colorProp = STYLE_PROPERTIES.find((p) => p.input === 'color')!;
    const choiceProp = STYLE_PROPERTIES.find((p) => p.input === 'choice')!;
    const fontProp = STYLE_PROPERTIES.find((p) => p.name === 'fontFamily')!;

    expect(StylerModel.variableKindOf(colorProp)).toBe('color');
    expect(StylerModel.variableKindOf(choiceProp)).toBeNull();
    expect(StylerModel.variableKindOf(fontProp)).toBe('font');

    expect(StylerModel.suitableVariables(colorProp, vars).map((v) => v.name)).toEqual(['--theme-accent']);
    expect(StylerModel.matchVariable('var(--theme-accent)', vars)?.label).toBe('Accent');
    expect(StylerModel.matchVariable('#ffffff', vars)).toBeNull();
  });

  it('updates part/state declarations immutably and prunes empty buckets', () => {
    const added = StylerModel.updateDeclarations({
      styles: {},
      part: 'root',
      state: 'hover',
      next: { color: '#111111' },
    });
    expect(added).toEqual({ root: { hover: { color: '#111111' } } });

    const pruned = StylerModel.updateDeclarations({
      styles: added,
      part: 'root',
      state: 'hover',
      next: {},
    });
    expect(pruned).toEqual({});
  });

  it('computes remaining properties and available groups', () => {
    const first = STYLE_PROPERTIES[0];
    const remaining = StylerModel.remainingProperties({ [first.name]: '1px' });
    expect(remaining.some((p) => p.name === first.name)).toBe(false);
    expect(StylerModel.availableGroups(remaining).length).toBeGreaterThan(0);
  });
});

describe('MosaicPattern', () => {
  it('generates deterministic 16-cell patterns per seed', () => {
    const a1 = MosaicPattern.cells('mosetta');
    const a2 = MosaicPattern.cells('mosetta');
    const b = MosaicPattern.cells('other-site');
    expect(a1).toHaveLength(16);
    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b);
  });
});
