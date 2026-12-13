import { describe, expect, it } from 'vitest';
import { packPalettePages } from '../src/palettePages.mjs';

const palette = '@acme/blog';
const version = '2.0.0';
const options = { palette, version, packageVersion: '1.0.0' };
const page = { kind: 'pages', name: 'home', document: { id: 'home', reference: '@acme/blog@1.0.0/main', pattern: '/', children: [] } };
const prefab = { kind: 'prefabs', name: 'home', document: { root: { id: 'home', reference: '@acme/blog@1.0.0/main', children: [] } } };
const declare = (entries) => ({ format: 1, entries });

describe('palette page bundle packing', () => {
  it('pins the release and rebases only that palette’s blueprint references', () => {
    const declaration = {
      ...declare([
        {
          ...page,
          document: {
            ...page.document,
            fallback: '@acme/blog@1.0.0/fallback',
            settings: { reference: '@acme/blog@1.0.0/preserved' },
            children: [
              { id: 'fresh', reference: '@acme/blog@1.0.0/card/server', children: [] },
              { id: 'shared', reference: '@acme/ui@1.0.0/card', children: [] },
              { id: 'old', reference: '@acme/blog@0.9.0/card', children: [] },
              { id: 'library', reference: '@acme/blog@live/catalog/prefab' },
              { id: 'literal', reference: 'leave-this-string-alone' },
            ],
          },
        },
        prefab,
      ]),
      palette,
      version: '1.0.0',
    };
    const source = structuredClone(declaration);
    const packed = packPalettePages(declaration, { ...options, packageVersion: '1.0.2' });
    expect(packed.endsWith('\n')).toBe(true);
    expect(JSON.parse(packed)).toEqual({
      format: 1,
      palette,
      version,
      entries: [
        {
          ...source.entries[0],
          document: {
            ...source.entries[0].document,
            reference: '@acme/blog@2.0.0/main',
            fallback: '@acme/blog@2.0.0/fallback',
            children: [
              { ...source.entries[0].document.children[0], reference: '@acme/blog@2.0.0/card/server' },
              ...source.entries[0].document.children.slice(1),
            ],
          },
        },
        { ...prefab, document: { root: { ...prefab.document.root, reference: '@acme/blog@2.0.0/main' } } },
      ],
    });
    expect(declaration).toEqual(source);
  });

  it('infers the authoring version from package metadata and permits an empty declaration', () => {
    const declared = declare([page]);
    expect(JSON.parse(packPalettePages(declared, options)).entries[0].document.reference).toBe('@acme/blog@2.0.0/main');
    expect(JSON.parse(packPalettePages(declared, { ...options, version: '1.0.0' })).entries).toEqual([page]);
    expect(JSON.parse(packPalettePages(declare([]), options))).toEqual({ format: 1, palette, version, entries: [] });
  });

  it.each([
    { ...options, palette: 'Bad Palette' },
    { ...options, version: null },
    { ...options, version: '2.0.0-beta.1' },
  ])('refuses invalid release metadata: %j', (target) => {
    expect(() => packPalettePages(declare([page]), target)).toThrow('the palette needs a valid name and exact version');
  });

  it.each([
    null,
    { ...declare([page]), format: 2 },
    { ...declare([page]), palette: '@acme/other' },
    { format: 1, entries: {} },
    declare(Array.from({ length: 257 }, () => page)),
  ])('refuses an invalid declaration envelope: %j', (declaration) => {
    expect(() => packPalettePages(declaration, options)).toThrow('expected a format 1 declaration for this palette');
  });

  it('refuses an invalid source version', () => {
    expect(() => packPalettePages({ ...declare([page]), version: 'latest' }, options)).toThrow('source reference version must be X.Y.Z');
    expect(() => packPalettePages(declare([page]), { ...options, packageVersion: undefined })).toThrow('source reference version must be X.Y.Z');
  });

  it.each([
    null,
    { ...page, kind: 'routes' },
    { ...page, name: 13 },
    { ...page, name: 'Home' },
    { ...page, document: null },
    { ...page, document: 'home' },
    { ...page, document: [] },
    { ...page, starter: true },
  ])('refuses an invalid content entry: %j', (entry) => {
    expect(() => packPalettePages(declare([entry]), options)).toThrow('each entry needs a valid kind, name, and document');
  });

  it('requires valid prefab roots and child nodes', () => {
    for (const root of [null, 1, []]) {
      expect(() => packPalettePages(declare([{ ...prefab, document: { root } }]), options)).toThrow('prefab home needs a root document');
    }
    for (const child of [null, 1, []]) {
      const badPage = { ...page, document: { ...page.document, children: [child] } };
      expect(() => packPalettePages(declare([badPage]), options)).toThrow('invalid blueprint node');
    }
  });

  it('rejects duplicate names within a content kind', () => {
    expect(() => packPalettePages(declare([page, page]), options)).toThrow('an entry name is declared twice in the same kind');
  });
});
