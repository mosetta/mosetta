// The workbench opens a preview through the host, which makes its key (a preview opens by a key
// alone): the open address carries the preview's token, its path and what goes on to it (the
// canvas's agent); where it leads keeps those, never the key's or a look's parameters.
import { describe, expect, it } from 'vitest';
import { previewOpenHref, previewOpenTarget } from '../../content/src/preview';

describe('opening a preview', () => {
  it('the open address and where it leads: the token, the path, what goes along', () => {
    const href = previewOpenHref('home.d-000001', '/blog/{slug}', { editorBridge: '_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_37' });
    expect(href).toBe('/__mosetta__/preview/open?previewToken=home.d-000001&path=%2Fblog%2F%7Bslug%7D&editorBridge=_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_37');
    const target = previewOpenTarget(new URL(href, 'https://acme.mosetta.app'))!;
    expect(target.pathname).toBe('/blog/%7Bslug%7D');
    expect(Object.fromEntries(target.searchParams)).toEqual({ previewToken: 'home.d-000001', editorBridge: '_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_37' });
  });

  it('a key or a look asked for through it is none of its business; a bad token or path is no preview', () => {
    const target = previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=home.x1x2x3&path=/&previewGrant=forged&previewOverride=acme:1'))!;
    expect([...target.searchParams.keys()]).toEqual(['previewToken']);
    expect(previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=../x&path=/'))).toBeNull();
    expect(previewOpenTarget(new URL('https://a.example/__mosetta__/preview/open?previewToken=home.x1x2x3&path=https://evil.example/'))).toBeNull();
  });
});
