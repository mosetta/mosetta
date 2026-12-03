import { describe, expect, it } from 'vitest';
import {
  DISTRIBUTION_TILE_NAME,
  PACKAGE_NAME_RE,
  TILE_FACETS,
  cssScopeClass,
  canonicalDepSpecifier,
  depAliasesOf,
  depCdnPath,
  entityArtifactPath,
  formatBlueprintRef,
  formatDepId,
  formatDistributionId,
  formatDraftId,
  formatPrefabRef,
  formatTileId,
  isDepId,
  isModuleUrl,
  isValidPackageName,
  packageOfId,
  parseBlueprintRef,
  parseDepArtifactPath,
  parseDepId,
  parseDraftId,
  parsePackageName,
  parsePrefabRef,
  parseTileArtifactPath,
  parseTileId,
  tileArtifactFilename,
  tileArtifactPath,
  tileBaseOf,
  tileCssFilename,
} from '../src/naming.mjs';

describe('@mosetta/core/naming', () => {
  it('validates and parses scoped and unscoped npm package names', () => {
    expect(PACKAGE_NAME_RE.test('@mosetta/blog-kit')).toBe(true);
    expect(parsePackageName('@mosetta/blog-kit')).toEqual({
      scope: '@mosetta',
      name: 'blog-kit',
      full: '@mosetta/blog-kit',
    });
    expect(parsePackageName('playground')).toEqual({
      scope: null,
      name: 'playground',
      full: 'playground',
    });
    expect(isValidPackageName('@acme/pkg.v2_test')).toBe(true);
    expect(isValidPackageName('BadUpperCase')).toBe(false);
    expect(isValidPackageName('@mosetta/bad..pkg')).toBe(false);
    expect(isValidPackageName('bad.')).toBe(false);
    expect(isValidPackageName('@only-scope')).toBe(false);
    expect(isValidPackageName('')).toBe(false);
  });

  it('formats and parses canonical tile IDs including nested tile paths and distribution IDs', () => {
    expect(TILE_FACETS.has('component')).toBe(true);
    expect(DISTRIBUTION_TILE_NAME).toBe('__palette__');

    const scopedNested = formatTileId({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      facet: 'component',
    });
    expect(scopedNested).toBe('@acme/ui@1.2.3/forms/button/component');
    expect(parseTileId(scopedNested)).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      facet: 'component',
    });

    const unscoped = formatTileId({
      pkg: 'playground',
      version: '0.0.1',
      tile: 'hero',
      facet: 'server',
    });
    expect(unscoped).toBe('playground@0.0.1/hero/server');
    expect(parseTileId(unscoped)).toEqual({
      pkg: 'playground',
      version: '0.0.1',
      tile: 'hero',
      facet: 'server',
    });

    const distId = formatDistributionId('@mosetta/blog-kit', '0.0.6');
    expect(distId).toBe('@mosetta/blog-kit@0.0.6/__palette__/distribution');
    expect(parseTileId(distId)).toEqual({
      pkg: '@mosetta/blog-kit',
      version: '0.0.6',
      tile: '__palette__',
      facet: 'distribution',
    });

    expect(parseTileId('@acme/ui@1.2.3/forms/button')).toBeNull();
    expect(parseTileId('@acme/ui@1.2.3/forms/button/unknown')).toBeNull();
    expect(parseTileId('@acme/ui@1.0.0/a\\b/component')).toBeNull();
    expect(parseTileId('deps/react@19.2.0')).toBeNull();
  });

  it('formats, parses, and maps CDN paths for dependency IDs', () => {
    expect(formatDepId('react', '19.2.0')).toBe('deps/react@19.2.0');
    expect(formatDepId('react/jsx-runtime', '19.2.0')).toBe('deps/react@19.2.0/jsx-runtime');
    expect(formatDepId('@mosetta/runtime', '0.0.44')).toBe('deps/@mosetta/runtime@0.0.44');
    expect(formatDepId('@mosetta/react/ssr', '0.0.44')).toBe('deps/@mosetta/react@0.0.44/ssr');

    expect(parseDepId('deps/@mosetta/runtime@0.0.44')).toEqual({
      pkg: '@mosetta/runtime',
      version: '0.0.44',
      subpath: null,
      specifier: '@mosetta/runtime',
    });
    expect(parseDepId('deps/react@19.2.0/jsx-runtime')).toEqual({
      pkg: 'react',
      version: '19.2.0',
      subpath: 'jsx-runtime',
      specifier: 'react/jsx-runtime',
    });
    expect(isDepId('deps/react@19.2.0')).toBe(true);
    expect(isDepId('@mosetta/ui@0.0.1/card/component')).toBe(false);
    expect(parseDepId('deps/@mosetta/runtime@live')).toBeNull();
    expect(parseDepId('deps/react@19.2.0/../evil')).toBeNull();
    expect(parseDepId('deps/react@19.2.0/a\\b')).toBeNull();

    expect(depCdnPath('deps/@mosetta/runtime@0.0.44')).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
    expect(depCdnPath('deps/react@19.2.0')).toBe('deps/react@19.2.0/react@19.2.0.js');
    expect(depCdnPath('deps/highlight.js@11.9.0')).toBe('deps/highlight.js@11.9.0/highlight.js@11.9.0.js');
    expect(depCdnPath('deps/@acme/highlight.js@11.9.0')).toBe('deps/@acme/highlight.js@11.9.0/highlight.js@11.9.0.js');
    expect(depCdnPath('deps/pkg@1.0.0/index')).toBe('deps/pkg@1.0.0/index.js');
    expect(depCdnPath('deps/pkg@1.0.0/index.js')).toBe('deps/pkg@1.0.0/index.js');
    expect(depCdnPath('deps/react@19.2.0/jsx-runtime')).toBe('deps/react@19.2.0/jsx-runtime.js');
    expect(depCdnPath('deps/dayjs@1.11.0/plugin/utc.css')).toBe('deps/dayjs@1.11.0/plugin/utc.css');
    expect(depCdnPath('deps/mjs-lib@1.0.0/esm.mjs')).toBe('deps/mjs-lib@1.0.0/esm.mjs');
  });

  it('disambiguates blueprint references with nested tile paths against TILE_FACETS', () => {
    expect(formatBlueprintRef({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button' })).toBe('@acme/ui@1.0.0/forms/button');
    expect(formatBlueprintRef({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button', facet: 'component' })).toBe('@acme/ui@1.0.0/forms/button');
    expect(formatBlueprintRef({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button', facet: 'editor' })).toBe('@acme/ui@1.0.0/forms/button/editor');

    expect(parseBlueprintRef('@acme/ui@1.0.0/forms/button')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/button',
      facet: 'component',
    });
    expect(parseBlueprintRef('@acme/ui@1.0.0/forms/button/editor')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/button',
      facet: 'editor',
    });
    expect(parseBlueprintRef('playground@live/theme/prefab')).toEqual({
      pkg: 'playground',
      version: 'live',
      tile: 'theme',
      facet: 'prefab',
    });
    expect(parseBlueprintRef('@acme/ui@1.0.0/forms/distribution')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/distribution',
      facet: 'component',
    });
    expect(parseBlueprintRef('@acme/ui@1.0.0/__palette__/distribution')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: '__palette__',
      facet: 'distribution',
    });
    const stylesComponentRef = formatBlueprintRef({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/styles',
      facet: 'component',
    });
    expect(stylesComponentRef).toBe('@acme/ui@1.0.0/forms/styles/component');
    expect(parseBlueprintRef(stylesComponentRef)).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/styles',
      facet: 'component',
    });
    expect(cssScopeClass({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/styles' }))
      .toBe(cssScopeClass(stylesComponentRef));
    expect(cssScopeClass('@acme/ui@1.0.0/forms/distribution'))
      .toBe(cssScopeClass('@acme/ui@1.0.0/forms/distribution/component'));
    expect(parseBlueprintRef('@acme/ui@1.0.0/a\\b')).toBeNull();
    expect(parseBlueprintRef('deps/react@19.2.0')).toBeNull();
  });

  it('handles prefab refs, draft IDs, module URL checks, and packageOfId', () => {
    expect(formatPrefabRef('@mosetta/blog-kit', 'postCard')).toBe('@mosetta/blog-kit@live/postCard/prefab');
    expect(parsePrefabRef('@mosetta/blog-kit@live/postCard/prefab')).toEqual({ pkg: '@mosetta/blog-kit', name: 'postCard' });
    expect(parsePrefabRef('@mosetta/blog-kit@1.0.0/postCard/prefab')).toBeNull();
    expect(parsePrefabRef('@mosetta/blog-kit@live/postCard/component')).toBeNull();

    expect(formatDraftId('@mosetta/docs', 'pr-42-v1')).toBe('@mosetta/docs:pr-42-v1');
    expect(parseDraftId('@mosetta/docs:pr-42-v1')).toEqual({ pkg: '@mosetta/docs', draft: 'pr-42-v1' });
    expect(parseDraftId('docs:v1')).toEqual({ pkg: 'docs', draft: 'v1' });
    expect(parseDraftId(':v1')).toBeNull();
    expect(parseDraftId('docs:')).toBeNull();
    expect(parseDraftId('docs:../bad')).toBeNull();

    expect(isModuleUrl('https://code.mosetta.dev/x.js')).toBe(true);
    expect(isModuleUrl('http://localhost:3000/x.js')).toBe(true);
    expect(isModuleUrl('/@mosetta/ui@0.0.1/heading/heading.component.js')).toBe(true);
    expect(isModuleUrl('@mosetta/ui@0.0.1/heading/component')).toBe(false);
    expect(isModuleUrl('deps/react@19.2.0')).toBe(false);

    expect(packageOfId('@mosetta/ui@0.0.1/heading/component')).toBe('@mosetta/ui');
    expect(packageOfId('@mosetta/ui@0.0.1/heading')).toBe('@mosetta/ui');
    expect(packageOfId('deps/@mosetta/runtime@0.0.44')).toBe('@mosetta/runtime');
    expect(packageOfId('deps/react@19.2.0/jsx-runtime')).toBe('react');
    expect(packageOfId('invalid')).toBeNull();
  });

  it('produces deterministic, CSS-valid scope classes across shorthand, full ID, and object inputs', () => {
    const shorthand = '@mosetta/blog-kit@0.0.6/forms/button';
    const full = '@mosetta/blog-kit@0.0.6/forms/button/component';
    const obj = { pkg: '@mosetta/blog-kit', version: '0.0.6', tile: 'forms/button', facet: 'component' as const };

    const c1 = cssScopeClass(shorthand);
    const c2 = cssScopeClass(full);
    const c3 = cssScopeClass(obj);

    expect(c1).toBe(c2);
    expect(c2).toBe(c3);
    expect(c1).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
    expect(cssScopeClass('@mosetta/blog-kit@0.0.6/forms/button/editor')).not.toBe(c1);
    expect(cssScopeClass('synthetic-box')).toMatch(/^m-synthetic-box-[0-9a-f]{8}$/);
  });

  it('rejects control characters, percent-encoded separators/dots/nulls, whitespace, and URL delimiters across all 5 parsers', () => {
    const payloads = [
      '\u0000',
      '\n',
      '\r',
      '\t',
      '\u001f',
      '\u007f',
      '\u0085',
      '\\',
      '%2f',
      '%2F',
      '%5c',
      '%5C',
      '%2e',
      '%00',
      '?',
      '#',
      'a b',
    ];

    for (const bad of payloads) {
      expect(parseTileId(`@acme/ui@1.0.0/tile${bad}name/component`), `tile:${JSON.stringify(bad)}`).toBeNull();
      expect(parseBlueprintRef(`@acme/ui@1.0.0/tile${bad}name`), `blueprint:${JSON.stringify(bad)}`).toBeNull();
      expect(parseDepId(`deps/react@19.2.0/sub${bad}path`), `dep:${JSON.stringify(bad)}`).toBeNull();
      expect(parsePrefabRef(`@acme/ui@live/prefab${bad}name/prefab`), `prefab:${JSON.stringify(bad)}`).toBeNull();
      expect(parseDraftId(`@acme/ui:draft${bad}name`), `draft:${JSON.stringify(bad)}`).toBeNull();
    }

    // Valid roundtrips remain intact
    expect(parseDepId('deps/react@19.2.0/jsx-runtime')).toEqual({
      pkg: 'react',
      version: '19.2.0',
      subpath: 'jsx-runtime',
      specifier: 'react/jsx-runtime',
    });
    expect(parseDepId('deps/@mosetta/core@0.0.44/naming')).toEqual({
      pkg: '@mosetta/core',
      version: '0.0.44',
      subpath: 'naming',
      specifier: '@mosetta/core/naming',
    });
    expect(parseTileId('@acme/ui@1.2.3-beta.1+build.4/forms/button/component')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3-beta.1+build.4',
      tile: 'forms/button',
      facet: 'component',
    });
    expect(parseDepId('deps/dayjs@1.11.0/plugin/utc.css')).toEqual({
      pkg: 'dayjs',
      version: '1.11.0',
      subpath: 'plugin/utc.css',
      specifier: 'dayjs/plugin/utc.css',
    });
  });

  it('computes tileBaseOf, tileCssFilename, and tileArtifactFilename across nested, facet-named, and dotted tiles', () => {
    expect(tileBaseOf('hero')).toBe('hero');
    expect(tileBaseOf('forms/button')).toBe('button');
    expect(tileBaseOf('a/b/c/widget')).toBe('widget');
    expect(tileBaseOf('card/styles')).toBe('styles');
    expect(tileBaseOf('forms/v2.button')).toBe('v2.button');
    expect(tileBaseOf('__palette__')).toBe('__palette__');

    expect(tileCssFilename('hero')).toBe('hero.styles.css');
    expect(tileCssFilename('hero', 'component')).toBe('hero.styles.css');
    expect(tileCssFilename('forms/button', 'component')).toBe('button.styles.css');
    expect(tileCssFilename('forms/button', 'editor')).toBe('button.editor.css');
    expect(tileCssFilename('forms/button', 'script')).toBe('button.script.css');
    expect(tileCssFilename('card/styles', 'component')).toBe('styles.styles.css');
    expect(tileCssFilename('card/styles', 'editor')).toBe('styles.editor.css');
    expect(tileCssFilename('forms/v2.button', 'component')).toBe('v2.button.styles.css');

    expect(tileArtifactFilename('forms/button', 'component')).toBe('button.component.js');
    expect(tileArtifactFilename('forms/button', 'component', 'json')).toBe('button.component.json');
    expect(tileArtifactFilename('forms/button', 'component', 'css')).toBe('button.styles.css');
    expect(tileArtifactFilename('forms/button', 'component', 'map')).toBe('button.component.js.map');
    expect(tileArtifactFilename('forms/button', 'component', 'js.map')).toBe('button.component.js.map');
    expect(tileArtifactFilename('forms/button', 'editor')).toBe('button.editor.js');
    expect(tileArtifactFilename('forms/button', 'editor', 'json')).toBe('button.editor.json');
    expect(tileArtifactFilename('forms/button', 'editor', 'css')).toBe('button.editor.css');
    expect(tileArtifactFilename('forms/button', 'editor', 'map')).toBe('button.editor.js.map');
    expect(tileArtifactFilename('forms/button', 'script')).toBe('button.script.js');
    expect(tileArtifactFilename('forms/button', 'script', 'json')).toBe('button.script.json');
    expect(tileArtifactFilename('forms/button', 'script', 'css')).toBe('button.script.css');
    expect(tileArtifactFilename('forms/button', 'script', 'map')).toBe('button.script.js.map');
    expect(tileArtifactFilename('forms/button', 'server')).toBe('button.server.mjs');
    expect(tileArtifactFilename('forms/button', 'server', 'json')).toBe('button.server.json');
    expect(tileArtifactFilename('forms/button', 'server', 'map')).toBe('button.server.mjs.map');
    expect(tileArtifactFilename('forms/button', 'server', 'mjs.map')).toBe('button.server.mjs.map');
    expect(tileArtifactFilename('forms/button', 'ssr')).toBe('button.ssr.mjs');
    expect(tileArtifactFilename('forms/button', 'ssr', 'json')).toBe('button.ssr.json');
    expect(tileArtifactFilename('forms/button', 'ssr', 'map')).toBe('button.ssr.mjs.map');
    expect(tileArtifactFilename('forms/button', 'ssr', 'mjs.map')).toBe('button.ssr.mjs.map');
    expect(tileArtifactFilename('__palette__', 'distribution', 'json')).toBe('distribution.json');
    expect(tileArtifactFilename('card/styles', 'component')).toBe('styles.component.js');
    expect(tileArtifactFilename('card/styles', 'component', 'css')).toBe('styles.styles.css');
    expect(tileArtifactFilename('forms/v2.card', 'component')).toBe('v2.card.component.js');
    expect(tileArtifactFilename('forms/v2.card', 'server', 'map')).toBe('v2.card.server.mjs.map');
  });

  it('derives store-relative artifact paths via tileArtifactPath and entityArtifactPath', () => {
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/component'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.js');
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/component', 'css'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.styles.css');
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/component', 'json'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.json');
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/component', 'map'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.js.map');
    expect(tileArtifactPath('acme@1.0.0/hero/server')).toBe('acme@1.0.0/hero/hero.server.mjs');
    expect(tileArtifactPath('acme@1.0.0/hero/ssr', 'map')).toBe('acme@1.0.0/hero/hero.ssr.mjs.map');
    expect(tileArtifactPath('@acme/ui@1.0.0/forms/button')).toBe('@acme/ui@1.0.0/forms/button/button.component.js');
    expect(tileArtifactPath({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button' }))
      .toBe('@acme/ui@1.0.0/forms/button/button.component.js');
    expect(tileArtifactPath({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button', facet: 'editor' }, 'css'))
      .toBe('@acme/ui@1.0.0/forms/button/button.editor.css');
    expect(tileArtifactPath('@mosetta/blog-kit@0.0.6/__palette__/distribution'))
      .toBe('@mosetta/blog-kit@0.0.6/distribution.json');
    expect(tileArtifactPath('acme@1.0.0/forms/distribution'))
      .toBe('acme@1.0.0/forms/distribution/distribution.component.js');
    expect(tileArtifactPath('acme@1.0.0/card/styles/component', 'css'))
      .toBe('acme@1.0.0/card/styles/styles.styles.css');
    expect(tileArtifactPath('acme@1.0.0/v2.card/component'))
      .toBe('acme@1.0.0/v2.card/v2.card.component.js');
    expect(tileArtifactPath('deps/react@19.2.0')).toBeNull();
    expect(tileArtifactPath('invalid')).toBeNull();
    expect(tileArtifactPath('')).toBeNull();

    expect(entityArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/component'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.js');
    expect(entityArtifactPath('@mosetta/blog-kit@0.0.6/forms/button/server', 'map'))
      .toBe('@mosetta/blog-kit@0.0.6/forms/button/button.server.mjs.map');
    expect(entityArtifactPath('@mosetta/blog-kit@0.0.6/__palette__/distribution'))
      .toBe('@mosetta/blog-kit@0.0.6/distribution.json');
    expect(entityArtifactPath('deps/@mosetta/runtime@0.0.44'))
      .toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
    expect(entityArtifactPath('deps/@mosetta/runtime@0.0.44', 'json'))
      .toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.json');
    expect(entityArtifactPath('deps/@mosetta/runtime@0.0.44', 'js.map'))
      .toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js.map');
    expect(entityArtifactPath('deps/highlight.js@11.9.0'))
      .toBe('deps/highlight.js@11.9.0/highlight.js@11.9.0.js');
    expect(entityArtifactPath('deps/highlight.js@11.9.0', 'json'))
      .toBe('deps/highlight.js@11.9.0/highlight.js@11.9.0.json');
    expect(entityArtifactPath('deps/highlight.js@11.9.0', 'js.map'))
      .toBe('deps/highlight.js@11.9.0/highlight.js@11.9.0.js.map');
    expect(entityArtifactPath('deps/pkg@1.0.0/index', 'js'))
      .toBe('deps/pkg@1.0.0/index.js');
    expect(entityArtifactPath('deps/pkg@1.0.0/index', 'json'))
      .toBe('deps/pkg@1.0.0/index.json');
    expect(entityArtifactPath('deps/pkg@1.0.0/index', 'js.map'))
      .toBe('deps/pkg@1.0.0/index.js.map');
    expect(entityArtifactPath('deps/react@19.2.0/jsx-runtime', 'js'))
      .toBe('deps/react@19.2.0/jsx-runtime.js');
    expect(entityArtifactPath('deps/dayjs@1.11.0/plugin/utc.css', 'css'))
      .toBe('deps/dayjs@1.11.0/plugin/utc.css');
    expect(entityArtifactPath('deps/dayjs@1.11.0/plugin/utc.css', 'json'))
      .toBe('deps/dayjs@1.11.0/plugin/utc.css.json');
    expect(entityArtifactPath('deps/mjs-lib@1.0.0/sub.mjs', 'js'))
      .toBe('deps/mjs-lib@1.0.0/sub.mjs');
    expect(entityArtifactPath('deps/mjs-lib@1.0.0/sub.mjs', 'json'))
      .toBe('deps/mjs-lib@1.0.0/sub.mjs.json');
    expect(entityArtifactPath('deps/mjs-lib@1.0.0/sub.mjs', 'js.map'))
      .toBe('deps/mjs-lib@1.0.0/sub.mjs.map');
    expect(entityArtifactPath('invalid')).toBeNull();
  });

  it('reverse-parses <tileBase>.<facet>.<ext>, distribution.json, and .map artifacts while rejecting legacy unprefixed paths', () => {
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.component.js')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'component',
      id: '@acme/ui@1.2.3/forms/button/component',
      ext: 'js',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.component.json')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'component',
      id: '@acme/ui@1.2.3/forms/button/component',
      ext: 'json',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.styles.css')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'component',
      id: '@acme/ui@1.2.3/forms/button/component',
      ext: 'css',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.editor.css')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'editor',
      id: '@acme/ui@1.2.3/forms/button/editor',
      ext: 'css',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.script.css')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'script',
      id: '@acme/ui@1.2.3/forms/button/script',
      ext: 'css',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.component.js.map')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'component',
      id: '@acme/ui@1.2.3/forms/button/component',
      ext: 'js.map',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.server.mjs')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'server',
      id: '@acme/ui@1.2.3/forms/button/server',
      ext: 'mjs',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.server.mjs.map')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'server',
      id: '@acme/ui@1.2.3/forms/button/server',
      ext: 'mjs.map',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3/forms/button/button.ssr.json')).toEqual({
      pkg: '@acme/ui',
      version: '1.2.3',
      tile: 'forms/button',
      tileBase: 'button',
      facet: 'ssr',
      id: '@acme/ui@1.2.3/forms/button/ssr',
      ext: 'json',
    });
    expect(parseTileArtifactPath('@mosetta/blog-kit@0.0.6/distribution.json')).toEqual({
      pkg: '@mosetta/blog-kit',
      version: '0.0.6',
      tile: '__palette__',
      tileBase: '__palette__',
      facet: 'distribution',
      id: '@mosetta/blog-kit@0.0.6/__palette__/distribution',
      ext: 'json',
    });

    // Edge cases: facet-named tile (`card/styles`) and dot-containing tile (`forms/v2.button`)
    expect(parseTileArtifactPath('acme@1.0.0/card/styles/styles.styles.css')).toEqual({
      pkg: 'acme',
      version: '1.0.0',
      tile: 'card/styles',
      tileBase: 'styles',
      facet: 'component',
      id: 'acme@1.0.0/card/styles/component',
      ext: 'css',
    });
    expect(parseTileArtifactPath('acme@1.0.0/card/styles/styles.component.js')).toEqual({
      pkg: 'acme',
      version: '1.0.0',
      tile: 'card/styles',
      tileBase: 'styles',
      facet: 'component',
      id: 'acme@1.0.0/card/styles/component',
      ext: 'js',
    });
    expect(parseTileArtifactPath('acme@1.0.0/forms/v2.button/v2.button.styles.css')).toEqual({
      pkg: 'acme',
      version: '1.0.0',
      tile: 'forms/v2.button',
      tileBase: 'v2.button',
      facet: 'component',
      id: 'acme@1.0.0/forms/v2.button/component',
      ext: 'css',
    });
    expect(parseTileArtifactPath('acme@1.0.0/forms/v2.button/v2.button.server.mjs.map')).toEqual({
      pkg: 'acme',
      version: '1.0.0',
      tile: 'forms/v2.button',
      tileBase: 'v2.button',
      facet: 'server',
      id: 'acme@1.0.0/forms/v2.button/server',
      ext: 'mjs.map',
    });
    expect(parseTileArtifactPath('@acme/ui@1.2.3-beta.1+build.4/forms/button/button.component.js')?.version)
      .toBe('1.2.3-beta.1+build.4');

    // Legacy unprefixed filenames, mismatched tileBase, auxiliary files, and deps/ MUST be rejected
    expect(parseTileArtifactPath('acme@1.0.0/card/styles.css')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/styles/styles.css')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/component.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/component.json')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/editor.css')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/server.mjs')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/ssr.mjs')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/component.js.map')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/other.component.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/forms/button/forms.component.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/loader.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/doc.md')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/modules.json')).toBeNull();
    expect(parseTileArtifactPath('deps/react@19.2.0/index.js')).toBeNull();
    expect(parseTileArtifactPath('deps/react@19.2.0/react@19.2.0.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/card/card.unknown.js')).toBeNull();
    expect(parseTileArtifactPath('acme@1.0.0/../card/card.component.js')).toBeNull();
  });

  it('reverse-parses root <pkgName>@<ver> and subpath dependency artifacts while rejecting invalid inputs', () => {
    expect(parseDepArtifactPath('deps/react@19.2.0/react@19.2.0.js')).toEqual({
      pkg: 'react',
      version: '19.2.0',
      subpath: null,
      specifier: 'react',
      id: 'deps/react@19.2.0',
      ext: 'js',
    });
    expect(parseDepArtifactPath('deps/react@19.2.0/react@19.2.0.json')?.ext).toBe('json');
    expect(parseDepArtifactPath('deps/react@19.2.0/react@19.2.0.js.map')?.ext).toBe('js.map');

    expect(parseDepArtifactPath('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js')).toEqual({
      pkg: '@mosetta/runtime',
      version: '0.0.44',
      subpath: null,
      specifier: '@mosetta/runtime',
      id: 'deps/@mosetta/runtime@0.0.44',
      ext: 'js',
    });
    expect(parseDepArtifactPath('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.json')?.id).toBe('deps/@mosetta/runtime@0.0.44');
    expect(parseDepArtifactPath('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js.map')?.ext).toBe('js.map');

    expect(parseDepArtifactPath('deps/highlight.js@11.9.0/highlight.js@11.9.0.js')).toEqual({
      pkg: 'highlight.js',
      version: '11.9.0',
      subpath: null,
      specifier: 'highlight.js',
      id: 'deps/highlight.js@11.9.0',
      ext: 'js',
    });
    expect(parseDepArtifactPath('deps/@acme/highlight.js@11.9.0/highlight.js@11.9.0.json')).toEqual({
      pkg: '@acme/highlight.js',
      version: '11.9.0',
      subpath: null,
      specifier: '@acme/highlight.js',
      id: 'deps/@acme/highlight.js@11.9.0',
      ext: 'json',
    });

    expect(parseDepArtifactPath('deps/pkg@1.0.0-rc.1/pkg@1.0.0-rc.1.js')?.version).toBe('1.0.0-rc.1');
    expect(parseDepArtifactPath('deps/pkg@1.0.0+build.1/pkg@1.0.0+build.1.js')?.version).toBe('1.0.0+build.1');

    // Real pkg/index subpath is distinct from root pkg
    expect(parseDepArtifactPath('deps/pkg@1.0.0/index.js')).toEqual({
      pkg: 'pkg',
      version: '1.0.0',
      subpath: 'index',
      specifier: 'pkg/index',
      id: 'deps/pkg@1.0.0/index',
      ext: 'js',
    });
    expect(parseDepArtifactPath('deps/pkg@1.0.0/index.json')?.id).toBe('deps/pkg@1.0.0/index');
    expect(parseDepArtifactPath('deps/pkg@1.0.0/index.js.map')?.ext).toBe('js.map');

    // Subpaths (.js, .mjs, .css, .json, .map)
    expect(parseDepArtifactPath('deps/react@19.2.0/jsx-runtime.js')).toEqual({
      pkg: 'react',
      version: '19.2.0',
      subpath: 'jsx-runtime',
      specifier: 'react/jsx-runtime',
      id: 'deps/react@19.2.0/jsx-runtime',
      ext: 'js',
    });
    expect(parseDepArtifactPath('deps/mjs-lib@1.0.0/esm.mjs')).toEqual({
      pkg: 'mjs-lib',
      version: '1.0.0',
      subpath: 'esm.mjs',
      specifier: 'mjs-lib/esm.mjs',
      id: 'deps/mjs-lib@1.0.0/esm.mjs',
      ext: 'mjs',
    });
    expect(parseDepArtifactPath('deps/mjs-lib@1.0.0/esm.mjs.json')).toEqual({
      pkg: 'mjs-lib',
      version: '1.0.0',
      subpath: 'esm.mjs',
      specifier: 'mjs-lib/esm.mjs',
      id: 'deps/mjs-lib@1.0.0/esm.mjs',
      ext: 'json',
    });
    expect(parseDepArtifactPath('deps/mjs-lib@1.0.0/esm.mjs.map')).toEqual({
      pkg: 'mjs-lib',
      version: '1.0.0',
      subpath: 'esm.mjs',
      specifier: 'mjs-lib/esm.mjs',
      id: 'deps/mjs-lib@1.0.0/esm.mjs',
      ext: 'mjs.map',
    });
    expect(parseDepArtifactPath('deps/dayjs@1.11.0/plugin/utc.css')).toEqual({
      pkg: 'dayjs',
      version: '1.11.0',
      subpath: 'plugin/utc.css',
      specifier: 'dayjs/plugin/utc.css',
      id: 'deps/dayjs@1.11.0/plugin/utc.css',
      ext: 'css',
    });
    expect(parseDepArtifactPath('deps/dayjs@1.11.0/plugin/utc.css.json')).toEqual({
      pkg: 'dayjs',
      version: '1.11.0',
      subpath: 'plugin/utc.css',
      specifier: 'dayjs/plugin/utc.css',
      id: 'deps/dayjs@1.11.0/plugin/utc.css',
      ext: 'json',
    });

    // Rejections
    expect(parseDepArtifactPath('react@19.2.0/react@19.2.0.js')).toBeNull();
    expect(parseDepArtifactPath('/deps/react@19.2.0/react@19.2.0.js')).toBeNull();
    expect(parseDepArtifactPath('private/deps/react@19.2.0/react@19.2.0.js')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@live/pkg@live.js')).toBeNull();
    expect(parseDepArtifactPath('deps/react@19.2.0')).toBeNull();
    expect(parseDepArtifactPath('deps/@mosetta/runtime@0.0.44/@mosetta/runtime@0.0.44.js')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/.js')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/a/.js')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/.mjs')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/a/.css')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/font.woff2')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/readme.txt')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/pkg@1.0.0.map')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/styles.css.map')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0+build.1/pkg@1.0.0%2Bbuild.1.js')).toBeNull();
    expect(parseDepArtifactPath('deps/pkg@1.0.0/../evil.js')).toBeNull();
    expect(parseDepArtifactPath('deps/BadPkg@1.0.0/BadPkg@1.0.0.js')).toBeNull();
  });

  it('canonicalizes dependency specifiers and computes dependency aliases without /index stripping or bare .js corruption', () => {
    expect(canonicalDepSpecifier('pkg')).toBe('pkg');
    expect(canonicalDepSpecifier('pkg/index')).toBe('pkg/index');
    expect(canonicalDepSpecifier('pkg/index.js')).toBe('pkg/index');
    expect(canonicalDepSpecifier('highlight.js')).toBe('highlight.js');
    expect(canonicalDepSpecifier('@scope/highlight.js')).toBe('@scope/highlight.js');
    expect(canonicalDepSpecifier('@scope/pkg')).toBe('@scope/pkg');
    expect(canonicalDepSpecifier('@scope/pkg/sub.js')).toBe('@scope/pkg/sub');
    expect(canonicalDepSpecifier('@scope/pkg/index.js')).toBe('@scope/pkg/index');
    expect(canonicalDepSpecifier('pkg/esm.mjs')).toBe('pkg/esm.mjs');
    expect(canonicalDepSpecifier('pkg/theme.css')).toBe('pkg/theme.css');
    expect(canonicalDepSpecifier('pkg/.js')).toBe('pkg/.js');

    expect(canonicalDepSpecifier(parseDepId('deps/highlight.js@11.9.0')!)).toBe('highlight.js');
    expect(canonicalDepSpecifier(parseDepId('deps/@scope/highlight.js@11.9.0')!)).toBe('@scope/highlight.js');
    expect(canonicalDepSpecifier(parseDepId('deps/pkg@1.0.0/index.js')!)).toBe('pkg/index');
    expect(canonicalDepSpecifier(parseDepId('deps/pkg@1.0.0/index')!)).toBe('pkg/index');

    expect(depAliasesOf('deps/pkg@1.0.0')).toEqual(['deps/pkg@1.0.0']);
    expect(depAliasesOf('deps/@scope/pkg@1.0.0')).toEqual(['deps/@scope/pkg@1.0.0']);
    expect(depAliasesOf('deps/highlight.js@11.9.0')).toEqual(['deps/highlight.js@11.9.0']);
    expect(depAliasesOf('deps/pkg@1.0.0/index')).toEqual(['deps/pkg@1.0.0/index', 'deps/pkg@1.0.0/index.js']);
    expect(depAliasesOf('deps/pkg@1.0.0/index.js')).toEqual(['deps/pkg@1.0.0/index.js', 'deps/pkg@1.0.0/index']);
    expect(depAliasesOf('deps/@scope/pkg@1.0.0/sub.js')).toEqual(['deps/@scope/pkg@1.0.0/sub.js', 'deps/@scope/pkg@1.0.0/sub']);
    expect(depAliasesOf('deps/pkg@1.0.0/esm.mjs')).toEqual(['deps/pkg@1.0.0/esm.mjs']);
    expect(depAliasesOf('deps/pkg@1.0.0/theme.css')).toEqual(['deps/pkg@1.0.0/theme.css']);
    expect(depAliasesOf('invalid')).toEqual(['invalid']);
  });
});
