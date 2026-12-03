// VERSIONS of distributions: compared as the numbers they are, in either spelling.
import { describe, expect, it } from 'vitest';
import { compareVersions, latestVersion, versionOfReference, withVersion } from '../src/versions';

describe('versions', () => {
  it('a reference names its version; a live prefab names none', () => {
    expect(versionOfReference('@acme/ui@0.10.2/forms/button/component')).toBe('0.10.2');
    expect(versionOfReference('@acme/ui@0.10.2/forms/button')).toBe('0.10.2');
    expect(versionOfReference('@acme/ui@live/hero/prefab')).toBeNull();
  });

  it('the same module at another version', () => {
    expect(withVersion('@acme/ui@0.0.1/forms/button/component', '0.0.2')).toBe('@acme/ui@0.0.2/forms/button/component');
    expect(withVersion('@acme/ui@0.0.1/forms/button', '0.0.2')).toBe('@acme/ui@0.0.2/forms/button');
  });

  it('compared as numbers, in either spelling — 0.0.10 is after 0.0.9', () => {
    expect(compareVersions('0.0.10', '0.0.9')).toBeGreaterThan(0);
    expect(compareVersions('0_0_1', '0.0.1')).toBe(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(latestVersion(['0.0.9', '0.0.10', '0.0.2'])).toBe('0.0.10');
    expect(latestVersion([])).toBeUndefined();
  });

  it('orders prereleases below stable releases and ignores build metadata per SemVer 2.0.0', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(ordered[i], ordered[i + 1]), `${ordered[i]} < ${ordered[i + 1]}`).toBeLessThan(0);
      expect(compareVersions(ordered[i + 1], ordered[i]), `${ordered[i + 1]} > ${ordered[i]}`).toBeGreaterThan(0);
    }
    expect(compareVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
    expect(compareVersions('1.0.0-alpha.1+001', '1.0.0-alpha.1+exp.sha')).toBe(0);
    expect(latestVersion(['1.0.0-alpha.1', '1.0.0', '1.0.0-rc.1'])).toBe('1.0.0');
  });
});
