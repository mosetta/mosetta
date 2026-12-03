// The workbench opens a preview through the host, which makes its key (a preview opens by a key
// alone): the open address carries the preview's token, its path and what goes on to it (the
// canvas's agent); where it leads keeps those, never the key's or a look's parameters.
import { describe, expect, it } from 'vitest';
import {
  lookOpenHref,
  overriddenReference,
  parsePreviewOverride,
  previewOpenHref,
  previewOpenTarget,
  previewOverrideKey,
} from '../src/preview';

describe('opening a preview', () => {
  it('the open address and where it leads: the token, the path, what goes along', () => {
    const bridge = '@mosetta/editor@0.0.37/previewBridge/component';
    const href = previewOpenHref('home.d-000001', '/blog/{slug}', { editorBridge: bridge });
    expect(href).toBe('/__mosetta__/preview/open?previewToken=home.d-000001&path=%2Fblog%2F%7Bslug%7D&editorBridge=%40mosetta%2Feditor%400.0.37%2FpreviewBridge%2Fcomponent');
    const target = previewOpenTarget(new URL(href, 'https://acme.mosetta.app'))!;
    expect(target.pathname).toBe('/blog/%7Bslug%7D');
    expect(Object.fromEntries(target.searchParams)).toEqual({ previewToken: 'home.d-000001', editorBridge: bridge });
  });

  it('a look at a page goes on with its rules (or none yet); a key asked for through it is none of its business; a bad token or path is no preview', () => {
    const look = previewOpenTarget(new URL(lookOpenHref('/blog', 'acme.card:3'), 'https://a.example'))!;
    expect(look.pathname + look.search).toBe('/blog?previewOverride=acme.card%3A3');
    expect(previewOpenTarget(new URL(lookOpenHref('/'), 'https://a.example'))!.search).toBe('?previewOverride=');
    const target = previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=home.x1x2x3&path=/&previewGrant=forged'))!;
    expect([...target.searchParams.keys()]).toEqual(['previewToken']);
    expect(previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?path=/')), 'neither a preview nor a look').toBeNull();
    expect(previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=../x&path=/'))).toBeNull();
    expect(previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=home.x1x2x3&path=https://evil.example/'))).toBeNull();
  });
});

describe('preview overrides for scoped palettes and nested tiles', () => {
  it('parses scoped @scope/pkg and nested tile rules and rewrites matching references', () => {
    const parsed = parsePreviewOverride('@acme/ui.forms/button:pr-42-v2,@acme/blog:main-v1');
    expect(parsed?.rules).toEqual([
      { namespace: '@acme/blog', tile: null, draft: 'main-v1' },
      { namespace: '@acme/ui', tile: 'forms/button', draft: 'pr-42-v2' },
    ]);
    expect(parsePreviewOverride('@acme/ui.:pr-1')).toBeNull();
    expect(parsePreviewOverride('@acme/ui..card:pr-1')).toBeNull();
    expect(parsePreviewOverride('foo.bar.:pr-1')).toBeNull();
    expect(parsePreviewOverride('@acme.scope/pkg:pr-1')).toBeNull();
    expect(parsePreviewOverride('@mosetta/editor.previewBridge:pr-1,acme.forms/cardItem:pr-2')?.rules).toEqual([
      { namespace: '@mosetta/editor', tile: 'previewBridge', draft: 'pr-1' },
      { namespace: 'acme', tile: 'forms/cardItem', draft: 'pr-2' },
    ]);
    expect(parsePreviewOverride('foo.bar.button:pr-1,@acme/ui.kit.forms/button:pr-2')?.rules).toEqual([
      { namespace: '@acme/ui.kit', tile: 'forms/button', draft: 'pr-2' },
      { namespace: 'foo.bar', tile: 'button', draft: 'pr-1' },
    ]);
    expect(overriddenReference('@acme/ui@1.0.0/forms/button/component', { '@acme/ui/forms/button': '2.0.0-draft' }))
      .toBe('@acme/ui@2.0.0-draft/forms/button/component');
    expect(overriddenReference('@acme/ui@1.0.0/forms/button', { '@acme/ui/forms/button': '2.0.0-draft' }))
      .toBe('@acme/ui@2.0.0-draft/forms/button');
    expect(overriddenReference('@acme/ui@live/header/prefab', { '@acme/ui/header': '2.0.0-draft' }))
      .toBe('@acme/ui@live/header/prefab');
  });

  it('disambiguates dotted npm package names when knownPalettes is supplied while preserving stateless acme.card', () => {
    expect(parsePreviewOverride('acme.card:pr-42-v1')?.rules).toEqual([
      { namespace: 'acme', tile: 'card', draft: 'pr-42-v1' },
    ]);
    expect(parsePreviewOverride('my.pkg:d-1', ['my.pkg', 'my.pkg.sub'])).toEqual({
      rules: [{ namespace: 'my.pkg', tile: null, draft: 'd-1' }],
      key: 'my.pkg:d-1',
    });
    expect(parsePreviewOverride('my.pkg:d-1,my.pkg.sub:d-6,my.pkg.sub.card:d-2', new Set(['my.pkg', 'my.pkg.sub']))?.rules).toEqual([
      { namespace: 'my.pkg', tile: null, draft: 'd-1' },
      { namespace: 'my.pkg.sub', tile: null, draft: 'd-6' },
      { namespace: 'my.pkg.sub', tile: 'card', draft: 'd-2' },
    ]);
    expect(previewOverrideKey([{ namespace: 'my.pkg', tile: null, draft: 'd-1' }])).toBe('my.pkg:d-1');
  });
});
