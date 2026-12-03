import { describe, expect, it } from 'vitest';
import { createResolver, extractModuleMatch, versionedUrl, versionTokenOf } from '../src/resolver.js';
import { depCdnPath, formatDepId } from '../src/naming.js';
import { createModuleLoader, extractModuleIdFromUrl } from '../src/loader.js';

const base = 'https://host.example/app/';
const lodash3 = formatDepId('lodash', '3.0.0');
const lodash4 = formatDepId('lodash', '4.17.21');
const react18 = formatDepId('react', '18.0.0');
const react19 = formatDepId('react', '19.2.0');
const urlFor = (root: string, id: string) => `${root}${depCdnPath(id)}`;

describe('runtime resolver', () => {
  it('resolves against the importer provider root derived from parentUrl (scoped & nested tiles)', () => {
    const r = createResolver({ base });
    const parent = 'https://cdn-a.example/provider1/@acme/ui@0.0.1/forms/button/button.component.js';
    expect(r.resolveUrl(lodash4, parent)).toBe(urlFor('https://cdn-a.example/provider1/', lodash4));
    expect(extractModuleIdFromUrl(parent)).toBe('@acme/ui@0.0.1/forms/button/component');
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
    const parent = 'https://cdn-b.example/p2/x@0.0.1/a/a.component.js';
    expect(r.resolveUrl(lodash3, parent)).toBe(urlFor('https://cdn-b.example/p2/', lodash4));
  });

  it('singleton collapses every version onto the configured one', () => {
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: () => {} });
    expect(r.resolveUrl(react18, undefined)).toBe(r.resolveUrl(react19, undefined));
    expect(r.resolveUrl(react18, undefined)).toBe(urlFor(base, react19));
  });

  it('singleton resolves against the HOST base regardless of the importer origin', () => {
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: () => {} });
    const fromA = r.resolveUrl(react19, 'https://cdn-a.example/p1/@acme/a@1.0.0/x/x.component.js');
    const fromB = r.resolveUrl(react18, 'https://cdn-b.example/p2/y@1.0.0/y/y.component.js');
    expect(fromA).toBe(fromB);
    expect(fromA).toBe(urlFor(base, react19));
  });

  it('warns ONCE per substitution across a major boundary, silent on equal version', () => {
    const msgs: string[] = [];
    const r = createResolver({ config: { shared: { react: { singleton: true, version: '19.2.0' } } }, base, warn: (m: string) => msgs.push(m) });
    r.resolveUrl(react18, 'https://cdn-a/x@1.0.0/x/x.component.js');
    r.resolveUrl(react18, 'https://cdn-a/x@1.0.0/x/x.component.js');
    r.resolveUrl(react19, 'https://cdn-a/x@1.0.0/x/x.component.js');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/singleton react: 18\.0\.0 → 19\.2\.0 \(major mismatch/);
  });

  it('returns null for non-dependency ids (module ids, absolute urls)', () => {
    const r = createResolver({ base });
    expect(r.resolveUrl('@some/app@0.0.1/hero/component', undefined)).toBeNull();
    expect(r.resolveUrl('https://host/x.js', undefined)).toBeNull();
  });

  it('handles .mjs dependency subpaths, subpath aliases, and root vs index non-collision across integrityOf/baseOf/loader', async () => {
    const mjsDep = 'deps/@acme/esm@1.0.0/mod.mjs';
    const rootDep = 'deps/lodash@4.17.21';
    const subDep = 'deps/lodash@4.17.21/fp';
    const aliasDep = 'deps/lodash@4.17.21/fp.js';
    const indexSubDep = 'deps/lodash@4.17.21/index.js';
    const r = createResolver({
      base,
      integrityOf: (id: string) => {
        if (id === rootDep) return 'sha256-ROOT==';
        if (id === subDep) return 'sha256-LD==';
        return undefined;
      },
    });
    expect(r.resolveUrl(mjsDep, undefined)).toBe(`${base}deps/@acme/esm@1.0.0/mod.mjs`);
    expect(r.resolveUrl(rootDep, undefined)).toBe(`${base}deps/lodash@4.17.21/lodash@4.17.21.js?v=ROOT`);
    expect(r.resolveUrl(aliasDep, undefined)).toBe(`${base}deps/lodash@4.17.21/fp.js?v=LD`);
    expect(r.resolveUrl(indexSubDep, undefined)).toBe(`${base}deps/lodash@4.17.21/index.js`);
    expect(extractModuleIdFromUrl(`${base}deps/@acme/esm@1.0.0/mod.mjs`)).toBe(mjsDep);
    expect(extractModuleIdFromUrl(`${base}deps/lodash@4.17.21/lodash@4.17.21.js`)).toBe(rootDep);
    expect(extractModuleIdFromUrl(`${base}deps/lodash@4.17.21/index.js`)).toBe('deps/lodash@4.17.21/index');

    const registry: Record<string, readonly [(req: (id: string) => unknown, exp: Record<string, unknown>) => void, readonly string[]]> = {
      [rootDep]: [(_req, exp) => {
        exp.kind = 'root';
      }, []],
      [subDep]: [(_req, exp) => {
        exp.ok = true;
      }, []],
      'deps/lodash@4.17.21/index': [(_req, exp) => {
        exp.kind = 'index-subpath';
      }, []],
    };
    const loader = createModuleLoader({ base, registry });
    const ns = await loader.import(aliasDep);
    expect(ns.ok).toBe(true);
    const indexNs = await loader.import(indexSubDep);
    expect(indexNs.kind).toBe('index-subpath');
  });

  it('does not skip deps or scoped packages after an @-prefixed CDN mount segment', () => {
    expect(extractModuleMatch('https://host.test/@cdn/deps/react@19.2.0/react@19.2.0.js')).toEqual({
      id: 'deps/react@19.2.0',
      root: 'https://host.test/@cdn/',
    });
    expect(extractModuleMatch('https://host.test/@cdn/@acme/ui@1.0.0/card/card.component.js')).toEqual({
      id: '@acme/ui@1.0.0/card/component',
      root: 'https://host.test/@cdn/',
    });
    expect(extractModuleIdFromUrl('https://host.test/@cdn/deps/react@19.2.0/react@19.2.0.js')).toBe('deps/react@19.2.0');
    expect(extractModuleIdFromUrl('https://host.test/@cdn/@acme/ui@1.0.0/card/card.component.js')).toBe('@acme/ui@1.0.0/card/component');
    expect(extractModuleMatch('https://host.test/deps/pkg@1.0.0-rc.1/pkg@1.0.0-rc.1.js')).toEqual({
      id: 'deps/pkg@1.0.0-rc.1',
      root: 'https://host.test/',
    });
    expect(extractModuleMatch('https://host.test/deps/pkg@1.0.0%2Bbuild.1/pkg@1.0.0%2Bbuild.1.js')).toEqual({
      id: 'deps/pkg@1.0.0+build.1',
      root: 'https://host.test/',
    });
  });

  it('preserves bare highlight.js package specifiers under shared pin/singleton rules', () => {
    const r = createResolver({
      base,
      config: { shared: { 'highlight.js': { singleton: true, version: '11.9.0' } } },
      warn: () => {},
    });
    expect(r.resolveUrl('deps/highlight.js@11.8.0', undefined))
      .toBe(`${base}deps/highlight.js@11.9.0/highlight.js@11.9.0.js`);
  });
});

describe('content-addressed artifact urls', () => {
  it('the version token is the integrity digest, url-safe and short; no integrity → the plain url', () => {
    expect(versionTokenOf('sha256-ab+c/d==')).toBe('ab-c_d');
    expect(versionTokenOf(undefined)).toBeNull();
    expect(versionedUrl('https://cdn/x/a@1.0.0/a/a.component.js', 'sha256-ZZZ=')).toBe('https://cdn/x/a@1.0.0/a/a.component.js?v=ZZZ');
    expect(versionedUrl('https://cdn/x/a.js?q=1', 'sha256-ZZZ=')).toBe('https://cdn/x/a.js?q=1&v=ZZZ');
    expect(versionedUrl('https://cdn/x/a.js', undefined)).toBe('https://cdn/x/a.js');
  });

  it('the resolver addresses a dependency by content when its integrity is known — and only then', () => {
    const id = formatDepId('zod', '3.0.0');
    const known = createResolver({ base: 'https://cdn/p/', integrityOf: (x: string) => (x === id ? 'sha256-QQ==' : undefined) });
    expect(known.resolveUrl(id)).toBe('https://cdn/p/deps/zod@3.0.0/zod@3.0.0.js?v=QQ');
    expect(createResolver({ base: 'https://cdn/p/' }).resolveUrl(id)).toBe('https://cdn/p/deps/zod@3.0.0/zod@3.0.0.js');
  });
});
