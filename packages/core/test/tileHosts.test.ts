import { describe, expect, it } from 'vitest';
import { brandOfId, mergeTileHosts } from '../src/internal';

describe('mergeTileHosts', () => {
  it('merges primary host, secondary hosts, and overlays with brand ownership, shared deps, and integrity checks', () => {
    expect(brandOfId('acme@0.0.1/hero/component')).toBe('acme');
    expect(brandOfId('@acme/ui@0.0.1/forms/button/component')).toBe('@acme/ui');
    expect(brandOfId('deps/@acme/ui@0.0.1')).toBe('package');
    expect(brandOfId('deps/react@19.2.0/jsx-runtime')).toBe('package');
    expect(brandOfId('plain-id')).toBeNull();

    const merged = mergeTileHosts([
      {
        key: 'platform',
        public: [
          { id: '@mosetta/ui-kit-react@0.0.27/heading/component' },
          { id: 'deps/@mosetta/ui-kit-react@0.0.27', integrity: 'sha384-dep1' },
        ],
        private: [],
      },
      {
        key: 'acme-site',
        public: [
          { id: 'acme@0.0.1/hero/component', integrity: 'sha384-abc' },
          { id: 'acme@0.0.1/promo/component' },
          { id: '@mosetta/ui-kit-react@0.0.27/heading/component', integrity: 'sha384-def' },
          { id: 'deps/@mosetta/ui-kit-react@0.0.27', integrity: 'sha384-dep2' },
        ],
        private: [],
      },
      {
        key: 'acme-draft',
        over: 'acme-site',
        public: [
          { id: 'acme@0.0.1/hero/component', integrity: 'sha384-new' },
          { id: '@mosetta/ui-kit-react@0.0.27/heading/component', integrity: 'sha384-bad' },
        ],
        private: [],
      },
    ]);

    expect(merged.public.entities.map((e) => [e.id, e.provider, e.integrity])).toEqual([
      ['@mosetta/ui-kit-react@0.0.27/heading/component', undefined, undefined],
      ['deps/@mosetta/ui-kit-react@0.0.27', undefined, 'sha384-dep1'],
      ['acme@0.0.1/hero/component', 'acme-draft', 'sha384-new'],
    ]);
    expect(merged.public.tileHostOf.get('acme@0.0.1/hero/component')).toBe('acme-draft');
    expect(merged.warnings).toEqual([
      'acme-site: acme@0.0.1/promo/component names no integrity — not taken',
      'acme-site: @mosetta/ui-kit-react belongs to platform — its entities of @mosetta/ui-kit-react are not taken',
      'deps/@mosetta/ui-kit-react@0.0.27: acme-site has other bytes than platform — the first stands',
      'acme-draft: @mosetta/ui-kit-react@0.0.27/heading/component is no tile of acme-site — not taken',
    ]);
  });
});
