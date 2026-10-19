// Effective-ssr walk + transitive closure units. Moved from the integration
// suite (test/ssrClosure.mjs) — vitest imports the TS source directly, no esbuild rig.
import { describe, expect, it } from 'vitest';
import { artifactPath, collectSsrRefs, resolveClosure } from '../../server/src/router/closure';

 
const node = (reference: string, extra: Record<string, unknown> = {}, children: any[] = []): any => ({ reference, children, ...extra });

describe('effective-ssr walk (collectSsrRefs)', () => {
  it('no root ssr:true → empty (shell-only default, zero closure work)', () => {
    expect(collectSsrRefs(node('app', {}, [node('a')]))).toEqual([]);
    expect(collectSsrRefs(node('app', { ssr: false }, [node('a')]))).toEqual([]);
  });

  it('ssr:false prunes the subtree; ssr:true deeper is a no-op (no islands)', () => {
    const tree = node('app', { ssr: true }, [
      node('a', {}, [node('deep')]),
      node('b', { ssr: false }, [node('island', { ssr: true })]),
    ]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'a', 'deep']);
  });

  it('lazy subtrees excluded; fallbacks ride; refs dedup', () => {
    const tree = node('app', { ssr: true, fallback: 'fb' }, [
      node('lazyone', { lazy: true }, [node('under-lazy')]),
      node('a', { fallback: 'fb' }),
      node('a'),
    ]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'fb', 'a']);
  });

  it('a node never says where its code lies: one of another source renders like any other', () => {
    // the catalog places code (one graph over every source); a stray `provider` on a node is no rule
    const tree = node('app', { ssr: true }, [node('card', { provider: 'shop' }, [node('under-card')])]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'card', 'under-card']);
  });
});

describe('transitive closure (resolveClosure)', () => {
  it('reaches deps of deps; unknown ids stay edge-less', () => {
    const graph = { app: ['react'], a: ['ui', 'react'], ui: ['react'], react: [] };
    expect(resolveClosure(['app', 'a', 'unknown'], graph).sort())
      .toEqual(['a', 'app', 'react', 'ui', 'unknown']);
  });
});

describe('artifactPath', () => {
  it('flat layout: every entity resolves under modules/', () => {
    expect(artifactPath('_ns_package_t_package_n_react_v_19_2_0'))
      .toBe('modules/_ns_package_t_package_n_react_v_19_2_0/_ns_package_t_package_n_react_v_19_2_0.js');
    expect(artifactPath('_ns_x_t_component_n_hero_v_1'))
      .toBe('modules/_ns_x_t_component_n_hero_v_1/_ns_x_t_component_n_hero_v_1.js');
  });
});
