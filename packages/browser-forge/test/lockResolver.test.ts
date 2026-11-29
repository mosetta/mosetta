import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  depPathToFilename,
  isSupportedRange,
  isValidNpmPackageName,
  lockMatchesPackageJson,
  parseLockPackages,
  parseSemver,
  resolvePnpmLockV9,
  satisfiesRange,
  selectBestVersion,
} from '../src/browser-forge';
import type { INpmAbbreviatedMetadata } from '../src/browser-forge';

describe('@mosetta/browser-forge: semver & range helpers', () => {
  it('parses and compares semver including prereleases and build metadata', () => {
    const a = parseSemver('1.2.3-alpha.1+build.9');
    const b = parseSemver('1.2.3-alpha.2');
    const c = parseSemver('1.2.3-alpha.beta');
    const d = parseSemver('1.2.3');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(c).not.toBeNull();
    expect(d).not.toBeNull();
    expect(parseSemver('not-a-semver')).toBeNull();

    expect(compareSemver(a!, b!)).toBeLessThan(0);
    expect(compareSemver(b!, c!)).toBeLessThan(0);
    expect(compareSemver(c!, d!)).toBeLessThan(0);
    expect(compareSemver(d!, d!)).toBe(0);
  });

  it('evaluates caret, tilde, comparator, hyphen, wildcard, OR, and prerelease ranges', () => {
    expect(satisfiesRange('1.5.0', '^1.2.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.2.0')).toBe(false);
    expect(satisfiesRange('0.2.5', '^0.2.1')).toBe(true);
    expect(satisfiesRange('0.3.0', '^0.2.1')).toBe(false);
    expect(satisfiesRange('0.0.3', '^0.0.3')).toBe(true);
    expect(satisfiesRange('0.0.4', '^0.0.3')).toBe(false);

    expect(satisfiesRange('1.2.9', '~1.2.3')).toBe(true);
    expect(satisfiesRange('1.3.0', '~1.2.3')).toBe(false);
    expect(satisfiesRange('1.9.0', '~1')).toBe(true);

    expect(satisfiesRange('1.5.0', '1.0.0 - 2.0.0')).toBe(true);
    expect(satisfiesRange('2.0.1', '1.0.0 - 2.0.0')).toBe(false);
    expect(satisfiesRange('2.9.9', '1.0 - 2')).toBe(true);
    expect(satisfiesRange('1.2.5', '1.2.x')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.0.0 || >=2.0.0 <3.0.0')).toBe(true);

    // Prereleases only match when explicitly opted into the same major.minor.patch tuple
    expect(satisfiesRange('1.2.3-beta.1', '^1.0.0')).toBe(false);
    expect(satisfiesRange('1.2.3-beta.2', '>=1.2.3-beta.1 <2.0.0')).toBe(true);
    expect(satisfiesRange('1.2.3-alpha.1', '*')).toBe(false);
    expect(satisfiesRange('1.2.3', '*')).toBe(true);
  });

  it('validates supported ranges, package names, and depPathToFilename', () => {
    expect(isSupportedRange('^1.2.3')).toBe(true);
    expect(isSupportedRange('latest')).toBe(true);
    expect(isSupportedRange('workspace:*')).toBe(false);
    expect(isSupportedRange('git+https://github.com/a/b.git')).toBe(false);
    expect(isSupportedRange('npm:clsx@^2')).toBe(false);
    expect(isSupportedRange('')).toBe(false);

    expect(isValidNpmPackageName('clsx')).toBe(true);
    expect(isValidNpmPackageName('@mosetta/ui')).toBe(true);
    expect(isValidNpmPackageName('../evil')).toBe(false);
    expect(isValidNpmPackageName('BadCaps')).toBe(false);

    expect(depPathToFilename('@mosetta/ui@1.0.0')).toBe('@mosetta+ui@1.0.0');
    expect(depPathToFilename('pkg@1.0.0(react@19.2.0)(react-dom@19.2.0)')).toBe('pkg@1.0.0_react@19.2.0_react-dom@19.2.0');
    expect(depPathToFilename('file:../local')).toBe('file+..+local');
    const longPath = `pkg@1.0.0(${'peer@1.0.0)('.repeat(15)}end@1.0.0)`;
    expect(depPathToFilename(longPath).length).toBeLessThanOrEqual(120);
  });

  it('selects preferred or highest matching version and respects dist-tags.latest', () => {
    const meta: INpmAbbreviatedMetadata = {
      name: 'demo',
      'dist-tags': { latest: '2.0.0' },
      versions: {
        '1.0.0': { version: '1.0.0' },
        '1.1.0': { version: '1.1.0' },
        '2.0.0': { version: '2.0.0' },
        '3.0.0-rc.1': { version: '3.0.0-rc.1' },
      },
    };
    expect(selectBestVersion(meta, 'latest')).toBe('2.0.0');
    expect(selectBestVersion(meta, '^1.0.0', '1.0.0')).toBe('1.0.0');
    expect(selectBestVersion(meta, '^1.0.0', '2.0.0')).toBe('1.1.0');
    expect(selectBestVersion(meta, '^9.0.0')).toBeNull();
  });
});

describe('@mosetta/browser-forge: resolvePnpmLockV9 & lockfileParser', () => {
  const registry: Record<string, INpmAbbreviatedMetadata> = {
    clsx: {
      name: 'clsx',
      'dist-tags': { latest: '2.1.1' },
      versions: {
        '2.1.0': { version: '2.1.0', dist: { integrity: 'sha512-clsx210' } },
        '2.1.1': { version: '2.1.1', dist: { integrity: 'sha512-clsx211' } },
      },
    },
    'my-helper': {
      name: 'my-helper',
      'dist-tags': { latest: '1.2.0' },
      versions: {
        '1.2.0': {
          version: '1.2.0',
          dependencies: { clsx: '^2.1.0' },
          bundledDependencies: ['tiny-inner'],
          dist: { integrity: 'sha512-helper120' },
        },
      },
    },
    'optional-peer-ok': {
      name: 'optional-peer-ok',
      versions: {
        '1.0.0': {
          version: '1.0.0',
          peerDependencies: { clsx: '^1.0.0' },
          peerDependenciesMeta: { clsx: { optional: true } },
        },
      },
    },
    'required-peer-clash': {
      name: 'required-peer-clash',
      versions: {
        '1.0.0': {
          version: '1.0.0',
          peerDependencies: { clsx: '^1.0.0' },
        },
      },
    },
  };

  const fetchMetadata = (name: string): Promise<INpmAbbreviatedMetadata | null> => Promise.resolve(registry[name] ?? null);

  it('resolves transitive deps, preserves existing lock preferences, and parses lock packages', async () => {
    const existingLock = [
      'lockfileVersion: \'9.0\'',
      'importers:',
      '  \'.\':',
      '    dependencies:',
      '      clsx:',
      '        specifier: ^2.1.0',
      '        version: 2.1.0',
    ].join('\n');

    const pkgJson = JSON.stringify({
      dependencies: { 'my-helper': '^1.0.0', 'optional-peer-ok': '^1.0.0' },
      devDependencies: { clsx: '^2.1.0' },
    });

    const res = await resolvePnpmLockV9({ packageJson: pkgJson, existingLock, fetchMetadata });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.resolved.clsx).toBe('2.1.0');
    expect(res.packageCount).toBe(3);
    expect(lockMatchesPackageJson(pkgJson, res.lockYaml)).toBe(true);
    expect(lockMatchesPackageJson(pkgJson, 'lockfileVersion: "6.0"')).toBe(false);
    expect(lockMatchesPackageJson('{bad json', res.lockYaml)).toBe(false);

    const parsed = parseLockPackages(res.lockYaml);
    expect(parsed.find((p) => p.name === 'clsx')?.integrity).toBe('sha512-clsx210');
    expect(parsed.find((p) => p.name === 'my-helper')?.dirRel)
      .toBe('node_modules/.pnpm/my-helper@1.2.0/node_modules/my-helper');
  });

  it('returns structured fallbacks and errors on unsupported graphs or bad manifests', async () => {
    expect(await resolvePnpmLockV9({ packageJson: '{not json', fetchMetadata }))
      .toMatchObject({ ok: false, fallback: false });

    expect(await resolvePnpmLockV9({ packageJson: JSON.stringify({ dependencies: { BadName: '^1.0.0' } }), fetchMetadata }))
      .toMatchObject({ ok: false, fallback: false });

    expect(await resolvePnpmLockV9({ packageJson: JSON.stringify({ dependencies: { missing: '^1.0.0' } }), fetchMetadata }))
      .toMatchObject({ ok: false, fallback: false });

    expect(await resolvePnpmLockV9({ packageJson: JSON.stringify({ dependencies: { clsx: '^9.0.0' } }), fetchMetadata }))
      .toMatchObject({ ok: false, fallback: false });

    expect(await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { clsx: '^2.1.0' }, pnpm: { overrides: { clsx: '2.1.0' } } }),
      fetchMetadata,
    })).toMatchObject({ ok: false, fallback: true });

    expect(await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { clsx: '^2.1.0', 'required-peer-clash': '^1.0.0' } }),
      fetchMetadata,
    })).toMatchObject({ ok: false, fallback: true });

    expect(await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { 'my-helper': '^1.0.0' } }),
      fetchMetadata,
      maxPackages: 1,
    })).toMatchObject({ ok: false, fallback: true });
  });
});
