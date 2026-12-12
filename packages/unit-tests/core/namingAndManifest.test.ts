import { describe, expect, it } from 'vitest';
import {
  ManifestValidationError,
  brandOfId,
  canonicalDepSpecifier,
  classifyPackageExports,
  cssScopeClass,
  depAliasesOf,
  entityArtifactPath,
  formatBlueprintRef,
  formatDepId,
  formatDistributionId,
  formatDraftId,
  formatPrefabRef,
  formatTileId,
  parseBlueprintRef,
  parseDepArtifactPath,
  parseDepId,
  parseDraftId,
  parseMosettaManifest,
  parsePrefabRef,
  parseTileArtifactPath,
  parseTileId,
  tileArtifactFilename,
  tileArtifactPath,
  tileBaseOf,
  tileCssFilename,
} from '@mosetta/core/internal';

describe('unit-tests/core naming and manifest contracts', () => {
  it('round-trips canonical IDs and CSS scope classes across @mosetta/core', () => {
    const tileId = formatTileId({
      pkg: '@mosetta/blog-kit',
      version: '0.0.6',
      tile: 'forms/button',
      facet: 'component',
    });
    expect(tileId).toBe('@mosetta/blog-kit@0.0.6/forms/button/component');
    expect(parseTileId(tileId)).toEqual({
      pkg: '@mosetta/blog-kit',
      version: '0.0.6',
      tile: 'forms/button',
      facet: 'component',
    });

    const bpRef = formatBlueprintRef({
      pkg: '@mosetta/blog-kit',
      version: '0.0.6',
      tile: 'forms/button',
    });
    expect(bpRef).toBe('@mosetta/blog-kit@0.0.6/forms/button');
    expect(parseBlueprintRef(bpRef)).toEqual(parseTileId(tileId));
    expect(cssScopeClass(bpRef)).toBe(cssScopeClass(tileId));

    const depId = formatDepId('@mosetta/runtime', '0.0.44');
    expect(parseDepId(depId)?.pkg).toBe('@mosetta/runtime');
    expect(brandOfId(depId)).toBe('package');
    expect(brandOfId(tileId)).toBe('@mosetta/blog-kit');

    expect(formatDistributionId('@mosetta/blog-kit', '0.0.6')).toBe('@mosetta/blog-kit@0.0.6/__palette__/distribution');
    expect(parsePrefabRef(formatPrefabRef('playground', 'hero'))).toEqual({ pkg: 'playground', name: 'hero' });
    expect(parseDraftId(formatDraftId('@mosetta/docs', 'pr-42'))).toEqual({ pkg: '@mosetta/docs', draft: 'pr-42' });

    expect(tileBaseOf('forms/button')).toBe('button');
    expect(tileCssFilename('forms/button', 'component')).toBe('button.styles.css');
    expect(tileArtifactFilename('forms/button', 'component')).toBe('button.component.js');
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.js');
    expect(entityArtifactPath(depId)).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
    expect(parseDepArtifactPath('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js')?.id).toBe(depId);
    expect(parseDepArtifactPath('deps/pkg@1.0.0/index.js')?.id).toBe('deps/pkg@1.0.0/index');
    expect(canonicalDepSpecifier('highlight.js')).toBe('highlight.js');
    expect(canonicalDepSpecifier('pkg/index.js')).toBe('pkg/index');
    expect(depAliasesOf(depId)).toEqual([depId]);
    expect(depAliasesOf('deps/pkg@1.0.0/index')).toEqual(['deps/pkg@1.0.0/index', 'deps/pkg@1.0.0/index.js']);
    expect(parseTileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/button.component.js')?.id).toBe(tileId);
  });

  it('validates package.json#mosetta and classifies exports', () => {
    const manifest = parseMosettaManifest({ title: 'Docs', excludeLibraries: ['@mosetta/editor'] });
    expect(manifest.title).toBe('Docs');
    expect(() => parseMosettaManifest({ publish: {} })).toThrow(ManifestValidationError);

    const classified = classifyPackageExports({
      '.': './src/index.ts',
      './card': './tiles/card/card.component.tsx',
      './*': './tiles/*/index.component.tsx',
    });
    expect(classified.ignored).toEqual(['.']);
    expect(classified.entries).toHaveLength(1);
    expect(classified.wildcards).toHaveLength(1);
  });

  it('accepts dotted-numeric package permission names consistently with build and identity', () => {
    const parsed = parseMosettaManifest({
      permissions: [
        { name: 'acme.123.publish', title: 'Publish', about: 'Publish tiles', target: 'resource' },
        { name: '@acme/kit.123.manage.all', title: 'Manage', about: 'Manage kit', target: 'project' },
      ],
    });
    expect(parsed.permissions?.map((p) => p.name)).toEqual([
      'acme.123.publish',
      '@acme/kit.123.manage.all',
    ]);
    expect(() => parseMosettaManifest({
      permissions: [
        { name: 'acme..123.publish', title: 'Bad', about: 'Double dot', target: 'resource' },
      ],
    })).toThrow(ManifestValidationError);
  });
});
