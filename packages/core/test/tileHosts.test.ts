import { describe, expect, it } from 'vitest';
import { brandOfId, mergeTileHosts } from '../src/core';

describe('mergeTileHosts', () => {
  it('merges primary host, secondary hosts, and overlays with brand ownership and integrity checks', () => {
    expect(brandOfId('_ns_acme_t_component_n_hero_v_0_0_1')).toBe('acme');
    expect(brandOfId('plain-id')).toBeNull();

    const merged = mergeTileHosts([
      {
        key: 'platform',
        public: [{ id: '_ns_mosetta-ui_t_component_n_heading_v_0_0_27' }],
        private: [],
      },
      {
        key: 'acme-site',
        public: [
          { id: '_ns_acme_t_component_n_hero_v_0_0_1', integrity: 'sha384-abc' },
          { id: '_ns_acme_t_component_n_promo_v_0_0_1' },
          { id: '_ns_mosetta-ui_t_component_n_heading_v_0_0_27', integrity: 'sha384-def' },
        ],
        private: [],
      },
      {
        key: 'acme-draft',
        over: 'acme-site',
        public: [
          { id: '_ns_acme_t_component_n_hero_v_0_0_1', integrity: 'sha384-new' },
          { id: '_ns_mosetta-ui_t_component_n_heading_v_0_0_27', integrity: 'sha384-bad' },
        ],
        private: [],
      },
    ]);

    expect(merged.public.entities.map((e) => [e.id, e.provider, e.integrity])).toEqual([
      ['_ns_mosetta-ui_t_component_n_heading_v_0_0_27', undefined, undefined],
      ['_ns_acme_t_component_n_hero_v_0_0_1', 'acme-draft', 'sha384-new'],
    ]);
    expect(merged.public.tileHostOf.get('_ns_acme_t_component_n_hero_v_0_0_1')).toBe('acme-draft');
    expect(merged.warnings).toEqual([
      'acme-site: _ns_acme_t_component_n_promo_v_0_0_1 names no integrity — not taken',
      'acme-site: mosetta-ui belongs to platform — its entities of mosetta-ui are not taken',
      'acme-draft: _ns_mosetta-ui_t_component_n_heading_v_0_0_27 is no tile of acme-site — not taken',
    ]);
  });
});
