// Runtime resolver units: formula resolution, parentUrl-derived provider routing,
// and policy (pin / singleton collapse / substitution warning). Moved from the integration
// suite (test/resolver.mjs) — pure logic, no build needed.
import { describe, expect, it } from 'vitest';
import { createResolver } from '@distrojs/runtime/resolver';
import { dependencyFullId } from '@distrojs/runtime/naming';

const base = 'https://host.example/app/';
const lodash3 = dependencyFullId('lodash', '3.0.0');
const lodash4 = dependencyFullId('lodash', '4.17.21');
const react18 = dependencyFullId('react', '18.0.0');
const react19 = dependencyFullId('react', '19.2.0');
const urlFor = (root: string, id: string) => `${root}modules/${id}/${id}.js`; // flat layout (all entities under modules/)

describe('runtime resolver', () => {
  it('resolves against the importer provider root derived from parentUrl', () => {
    const r = createResolver({ base });
    const parent = 'https://cdn-a.example/provider1/modules/_ns_x_t_component_n_a_v_0_0_1/_ns_x_t_component_n_a_v_0_0_1.js';
    expect(r.resolveUrl(lodash4, parent)).toBe(urlFor('https://cdn-a.example/provider1/', lodash4));
  });

  it('falls back to the configured base without a parent', () => {
    const r = createResolver({ base });
    expect(r.resolveUrl(lodash4, undefined)).toBe(urlFor(base, lodash4));
  });

  it('lets two versions coexist when no pin/singleton applies', () => {
    const r = createResolver({ base });
    expect(r.resolveUrl(lodash3, undefined)).not.toBe(r.resolveUrl(lodash4, undefined));
  });

  it('pin remaps the version but keeps the importer provider origin', () => {
    const r = createResolver({ base, config: { shared: { lodash: { pin: '4.17.21' } } }, warn: () => {} });
    const parent = 'https://cdn-b.example/p2/modules/_ns_x_t_component_n_a_v_0_0_1/_ns_x_t_component_n_a_v_0_0_1.js';
    expect(r.resolveUrl(lodash3, parent)).toBe(urlFor('https://cdn-b.example/p2/', lodash4));
  });

  it('singleton collapses every version onto the configured one', () => {
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: () => {} });
    expect(r.resolveUrl(react18, undefined)).toBe(r.resolveUrl(react19, undefined));
    expect(r.resolveUrl(react18, undefined)).toBe(urlFor(base, react19));
  });

  it('singleton resolves against the HOST base regardless of the importer origin', () => {
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: () => {} });
    const fromA = r.resolveUrl(react19, 'https://cdn-a.example/p1/modules/x/x.js');
    const fromB = r.resolveUrl(react18, 'https://cdn-b.example/p2/modules/y/y.js');
    expect(fromA).toBe(fromB);
    expect(fromA).toBe(urlFor(base, react19));
  });

  it('warns ONCE per substitution across a major boundary, silent on equal version', () => {
    const msgs: string[] = [];
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: (m: string) => msgs.push(m) });
    r.resolveUrl(react18, 'https://cdn-a/modules/x/x.js'); // 18 → 19, major mismatch
    r.resolveUrl(react18, 'https://cdn-a/modules/x/x.js'); // repeat → deduped
    r.resolveUrl(react19, 'https://cdn-a/modules/x/x.js'); // 19 → 19, no substitution
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/singleton react: 18\.0\.0 → 19\.2\.0 \(major mismatch/);
  });

  it('returns null for non-dependency ids (module ids, absolute urls)', () => {
    const r = createResolver({ base });
    expect(r.resolveUrl('_ns_some-app_t_component_n_hero_v_0_0_1', undefined)).toBeNull();
    expect(r.resolveUrl('https://host/x.js', undefined)).toBeNull();
  });
});

describe('content-addressed artifact urls', () => {
  it('the version token is the integrity digest, url-safe and short; no integrity → the plain url', async () => {
    const { versionTokenOf, versionedUrl } = await import('../../runtime/src/resolver.js');
    expect(versionTokenOf('sha256-ab+c/d==')).toBe('ab-c_d');
    expect(versionTokenOf(undefined)).toBeNull();
    expect(versionedUrl('https://cdn/x/modules/a/a.js', 'sha256-ZZZ=')).toBe('https://cdn/x/modules/a/a.js?v=ZZZ');
    expect(versionedUrl('https://cdn/x/a.js?q=1', 'sha256-ZZZ=')).toBe('https://cdn/x/a.js?q=1&v=ZZZ');
    expect(versionedUrl('https://cdn/x/a.js', undefined)).toBe('https://cdn/x/a.js');
  });

  it('the resolver addresses a dependency by content when its integrity is known — and only then', async () => {
    const { createResolver } = await import('../../runtime/src/resolver.js');
    const id = '_ns_package_t_package_n_zod_v_3_0_0';
    const known = createResolver({ base: 'https://cdn/p/', integrityOf: (x: string) => (x === id ? 'sha256-QQ==' : undefined) });
    expect(known.resolveUrl(id)).toBe(`https://cdn/p/modules/${id}/${id}.js?v=QQ`);
    expect(createResolver({ base: 'https://cdn/p/' }).resolveUrl(id)).toBe(`https://cdn/p/modules/${id}/${id}.js`);
  });
});
