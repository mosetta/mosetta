import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core';
import {
  ManifestValidationError,
  classifyPackageExports,
  isTileFacetFile,
  parseMosettaManifest,
} from '../src/internal';

describe('@mosetta/core manifest schema and exports classifier', () => {
  it('validates all 14 package.json#mosetta fields', () => {
    const parsed = parseMosettaManifest({
      title: 'Blog kit',
      description: 'Articles and galleries.',
      icon: './assets/icon.svg',
      cover: './assets/cover.svg',
      base: false,
      internal: false,
      permissions: [
        { name: '@mosetta/blog-kit.publish', title: 'Publish', about: 'Publish blog posts', target: 'resource' },
      ],
      service: { grant: ['@media', '@mosetta/ui-kit-react', '@mosetta/ui-kit-react/forms/button'] },
      workbench: { assistant: 'post-list.ask', tools: 'forms/button.run' },
      telemetryEvents: './telemetry/events.ts',
      excludeLibraries: ['@mosetta/editor'],
      assetExtensions: ['.glsl'],
      buildConfigWasm: { lightningcss: 'lightningcss-wasm' },
      source: 'https://github.com/mosetta/mosetta/tree/HEAD/packages/blog-kit',
    });

    expect(parsed.title).toBe('Blog kit');
    expect(parsed.excludeLibraries).toEqual(['@mosetta/editor']);
    expect(parsed.service?.grant).toEqual(['@media', '@mosetta/ui-kit-react', '@mosetta/ui-kit-react/forms/button']);
  });

  it('rejects forbidden legacy fields, unknown fields, and host URLs with ManifestValidationError', () => {
    for (const forbiddenKey of ['brand', 'namespace', 'type', 'libraries', 'devLibraries', 'publish', 'id', 'tileHosts', 'devPages']) {
      let caught: unknown;
      try {
        parseMosettaManifest({ [forbiddenKey]: 'x' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ManifestValidationError);
      expect(AppError.isAppError(caught, 'INVALID_MOSETTA_MANIFEST')).toBe(true);
    }

    expect(() => parseMosettaManifest({ unknownKnob: true })).toThrow(/unknown field/);
    expect(() => parseMosettaManifest({ source: 'https://api.mosetta.dev/palettes' })).toThrow(/host URLs/);
    expect(() => parseMosettaManifest({ description: 'Hosted on mosetta.org' })).toThrow(/host URLs/);
    expect(() => parseMosettaManifest({ excludeLibraries: ['INVALID_PKG'] })).toThrow(/valid package name/);
    expect(() => parseMosettaManifest(null)).toThrow(/plain object/);
  });

  it('matches conventional tile facet files and classifies all 3 package.json#exports forms + non-tiles', () => {
    expect(isTileFacetFile('./tiles/card/card.component.tsx')).toEqual({ stem: 'card', facet: 'component' });
    expect(isTileFacetFile('./tiles/card/card.styles.css')).toEqual({ stem: 'card', facet: 'styles' });
    expect(isTileFacetFile('./src/utils.ts')).toBeNull();

    const classified = classifyPackageExports({
      '.': './src/index.ts',
      './types': './src/types.ts',
      './internal': null,
      './card': './tiles/card/card.component.tsx',
      './forms/button': { default: './tiles/forms/button/button.component.tsx' },
      './post-list': {
        'mosetta:component': './src/postList/view.tsx',
        'mosetta:editor': './src/postList/inspector.tsx',
        'mosetta:server': './src/postList/actions.ts',
        'mosetta:styles': './src/postList/styles.css',
        default: './src/postList/view.tsx',
      },
      './*': './tiles/*/index.component.tsx',
    });

    expect(classified.ignored).toEqual(['.', './types']);
    expect(classified.blocked.has('./internal')).toBe(true);
    expect(classified.hasRouter).toBe(false);
    expect(classified.wildcards).toEqual([
      { keyPattern: './*', target: './tiles/*/index.component.tsx' },
    ]);
    expect(classified.entries).toEqual([
      { tile: 'card', facets: { component: './tiles/card/card.component.tsx' }, explicit: true },
      { tile: 'forms/button', facets: { component: './tiles/forms/button/button.component.tsx' }, explicit: true },
      {
        tile: 'post-list',
        facets: {
          component: './src/postList/view.tsx',
          editor: './src/postList/inspector.tsx',
          server: './src/postList/actions.ts',
          styles: './src/postList/styles.css',
        },
        explicit: true,
      },
    ]);

    const withRouter = classifyPackageExports({
      './legacy': './tiles/legacy/legacy.router.ts',
      './legacy2': { 'mosetta:router': './tiles/legacy2/r.ts' },
    });
    expect(withRouter.hasRouter).toBe(true);
    expect(withRouter.ignored).toEqual([]);
    expect(withRouter.entries).toEqual([
      { tile: 'legacy', facets: { router: './tiles/legacy/legacy.router.ts' }, explicit: true },
      { tile: 'legacy2', facets: { router: './tiles/legacy2/r.ts' }, explicit: true },
    ]);

    expect(classifyPackageExports({ './*': './tiles/*/*.router.ts' }).hasRouter).toBe(true);
    expect(classifyPackageExports({ './*': { default: './tiles/*/*.router.ts' } }).hasRouter).toBe(true);
    expect(classifyPackageExports({ './*': { 'mosetta:router': './tiles/*/r.ts' } }).hasRouter).toBe(true);
    expect(classifyPackageExports({ './*': './tiles/*/index.component.tsx' }).hasRouter).toBe(false);
  });
});
