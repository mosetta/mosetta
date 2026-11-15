import { describe, expect, it } from 'vitest';
import { distributionDescriptor, permissionDefinitionsOf } from '../../build/src/build.mjs';
import { PermissionCatalogue } from '../../content/src/permissionCatalogue';

const declaration = { name: 'reviews.approve', title: 'Approve', about: 'Approve a reviewed document', target: 'resource' };

describe('palette permission declarations', () => {
  it('ships validated declarations in the distribution descriptor consumed by the role catalogue', () => {
    const fileSystem = {
      readJson: (file: string) => file.endsWith('mosetta.json') ? { brand: 'reviews', permissions: [declaration] } : {},
      exists: () => false,
    };
    const descriptor = distributionDescriptor(fileSystem, { dir: '/reviews', namespace: 'reviews', version: '1.0.0' }, () => null);
    expect(descriptor.permissions).toEqual([declaration]);
    if (!descriptor.permissions) throw new Error('the palette lost its declared permissions');
    const catalogue = new PermissionCatalogue([{ brand: 'reviews', permissions: descriptor.permissions }]);
    expect(catalogue.get('reviews.approve')).toEqual(declaration);
  });

  it('rejects foreign prefixes, wildcard grants, duplicate operations and unknown declaration fields', () => {
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, name: 'content.edit' }])).toThrow(/under reviews/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, name: 'reviews.*' }])).toThrow(/explicit operation/);
    expect(() => permissionDefinitionsOf('reviews', [declaration, declaration])).toThrow(/duplicates/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, role: 'owner' }])).toThrow(/requires name/);
  });

  it('rejects an ambiguous target and unnamed permission, and bounds manifest input', () => {
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, target: 'any' }])).toThrow(/target/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, about: '' }])).toThrow(/title and description/);
    expect(() => permissionDefinitionsOf('reviews', {})).toThrow(/array/);
    expect(() => permissionDefinitionsOf('reviews', Array(201).fill(declaration))).toThrow(/at most 200/);
    expect(permissionDefinitionsOf('reviews', undefined)).toEqual([]);
  });
});
