// VERSIONS of distributions (ADR-0061): compared as the numbers they are, in either spelling.
import { describe, expect, it } from 'vitest';
import { compareVersions, encodeVersion, latestVersion, versionOfReference, withVersion } from '../../content/src/versions';

describe('versions', () => {
  it('a reference names its version; a live prefab names none', () => {
    expect(versionOfReference('_ns_mosetta-ui_t_component_n_button_v_0_10_2')).toBe('0.10.2');
    expect(versionOfReference('_ns_acme_t_prefab_n_hero_v_live')).toBeNull();
  });

  it('the same module at another version', () => {
    expect(withVersion('_ns_mosetta-ui_t_component_n_button_v_0_0_1', '0.0.2')).toBe('_ns_mosetta-ui_t_component_n_button_v_0_0_2');
    expect(encodeVersion('1.2.3')).toBe('1_2_3');
  });

  it('compared as numbers, in either spelling — 0.0.10 is after 0.0.9', () => {
    expect(compareVersions('0.0.10', '0.0.9')).toBeGreaterThan(0);
    expect(compareVersions('0_0_1', '0.0.1')).toBe(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(latestVersion(['0.0.9', '0.0.10', '0.0.2'])).toBe('0.0.10');
    expect(latestVersion([])).toBeUndefined();
  });
});
