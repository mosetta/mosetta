// deploy upload order: every artifact before the catalogs, the private aggregate last. A catalog
// published before its artifacts lets a page pin bytes that are not uploaded yet. And what goes up
// at all: the release plan.
import { describe, expect, it } from 'vitest';
import { conflictMessage, frameworkFreeShape, releasePlan, settleRebuilds, uploadPhases } from '../../cli/src/deploy.mjs';
import { nextVersion } from '../../cli/src/version.mjs';

const f = (key) => ({ file: `/dist/${key}`, key });

describe('deploy upload phases', () => {
  it('uploads artifacts first and the catalogs last, the private aggregate at the very end', () => {
    const phases = uploadPhases(
      [f('modules.json'), f('modules/a/a.js'), f('modules/a/a.json')],
      [f('modules.json'), f('modules/s/s.js')],
    );
    expect(phases.map((p) => [p.store, p.files.map((x) => x.key)])).toEqual([
      ['public-code', ['modules/a/a.js', 'modules/a/a.json']],
      ['private-code', ['modules/s/s.js']],
      ['public-code', ['modules.json']],
      ['private-code', ['modules.json']],
    ]);
  });

  it('uploads the distribution\'s prefabs with the public catalog, after every artifact they name', () => {
    const [artifacts, , catalog] = uploadPhases([f('modules.json'), f('modules/a/a.js'), f('prefabs/workbench.unit.json')], []);
    expect(artifacts.files.map((x) => x.key)).toEqual(['modules/a/a.js']);
    expect(catalog.files.map((x) => x.key)).toEqual(['modules.json', 'prefabs/workbench.unit.json']);
  });

  it('keeps the short public life for artifacts and always revalidates the public catalog', () => {
    const [artifacts, , catalog] = uploadPhases([f('modules.json'), f('x.js')], []);
    expect(artifacts.cacheControl).toBe('public, max-age=300');
    expect(catalog.cacheControl).toBe('no-cache');
  });
});

// THE RELEASE PLAN: a deployed version never takes new bytes — and the catalog keeps every version
// deployed, so pages naming an older one keep rendering (ADR-0061)
describe('release plan', () => {
  const mod = (name, version, integrity) => ({
    id: `_ns_acme-ui_t_component_n_${name}_v_${version.replace(/\./g, '_')}`,
    reference: { namespace: 'acme-ui', name, type: 'component', version },
    integrity,
  });
  const pkg = (name, version, integrity, local = false) => ({
    id: `_ns_package_t_package_n_${name}_v_${version.replace(/\./g, '_')}`,
    reference: { type: 'package', specifier: name, version },
    integrity,
    ...(local ? { local: true } : {}),
  });

  it('a store never deployed to takes everything', () => {
    const built = [mod('button', '1.0.0', 'sha-a'), pkg('react', '19.2.0', 'sha-r')];
    const plan = releasePlan([], built);
    expect([...plan.fresh]).toEqual(built.map((e) => e.id));
    expect(plan.catalog).toEqual(built);
    expect(plan.conflicts).toEqual([]);
  });

  it('the same bytes again: nothing to upload, nothing refused', () => {
    const deployed = [mod('button', '1.0.0', 'sha-a')];
    const plan = releasePlan(deployed, [mod('button', '1.0.0', 'sha-a')]);
    expect(plan.fresh.size).toBe(0);
    expect(plan.same).toEqual([deployed[0].id]);
  });

  it('a new version goes up BESIDE the deployed one — the catalog names both', () => {
    const plan = releasePlan([mod('button', '1.0.0', 'sha-a')], [mod('button', '1.0.1', 'sha-b')]);
    expect([...plan.fresh]).toEqual([mod('button', '1.0.1', 'sha-b').id]);
    expect(plan.catalog.map((e) => e.reference.version)).toEqual(['1.0.0', '1.0.1']);
  });

  it('new bytes under a deployed version are refused — the distribution, or a package of its own sources', () => {
    const plan = releasePlan(
      [mod('button', '1.0.0', 'sha-a'), pkg('@acme/kit-core', '1.0.0', 'sha-c', true)],
      [mod('button', '1.0.0', 'sha-NEW'), pkg('@acme/kit-core', '1.0.0', 'sha-NEW', true)],
    );
    expect(plan.conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0', 'package @acme/kit-core@1.0.0']);
    const message = conflictMessage(plan.conflicts, 'providers.json');
    expect(message).toContain('acme-ui@1.0.0: mosetta version patch --package acme-ui');
    expect(message).toContain('package @acme/kit-core@1.0.0: release a new version of the package');
  });

  it('a published package with other bytes under its version (another build tool): the first copy stays', () => {
    const plan = releasePlan([pkg('react', '19.2.0', 'sha-r')], [pkg('react', '19.2.0', 'sha-r2')]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.kept).toEqual([pkg('react', '19.2.0', 'sha-r').id]);
    expect(plan.catalog[0].integrity, 'the catalog names the bytes the store holds').toBe('sha-r');
  });

  it('what a release says about itself is part of it: other words under a deployed version are refused', () => {
    const distribution = (title) => ({ id: '_ns_acme-ui_t_distribution_n_acme-ui_v_1_0_0', reference: { namespace: 'acme-ui', name: 'acme-ui', type: 'distribution', version: '1.0.0' }, title, assets: [] });
    expect(releasePlan([distribution('Acme UI')], [{ ...distribution('Acme UI') }]).conflicts).toEqual([]);
    expect(releasePlan([distribution('Acme UI')], [distribution('Acme kit')]).conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0']);
  });
});

describe('a rebuild for a new framework is no new version', () => {
  const button = '_ns_acme-ui_t_component_n_button_v_1_0_0';
  const code = (framework) => `System.register(["_ns_package_t_package_n_a_mosetta_react_v_${framework}","_ns_package_t_package_n_react_v_19_2_0"], function(){ /* the button */ });`;

  it('the framework\'s versions are left out of the shape; anything else stays', () => {
    expect(frameworkFreeShape(code('0_0_1'))).toBe(frameworkFreeShape(code('0_0_2')));
    expect(frameworkFreeShape(code('0_0_1').replace('19_2_0', '19_3_0')), 'another react is another block').not.toBe(frameworkFreeShape(code('0_0_1')));
  });

  it('a conflict that differs only in the framework stays as deployed; a real change is still refused', async () => {
    const plan = releasePlan(
      [{ id: button, reference: { namespace: 'acme-ui', type: 'component', version: '1.0.0' }, integrity: 'sha-old' }],
      [{ id: button, reference: { namespace: 'acme-ui', type: 'component', version: '1.0.0' }, integrity: 'sha-new' }],
    );
    const rebuilt = await settleRebuilds(plan, async () => code('0_0_1'), async () => code('0_0_2'));
    expect(rebuilt.conflicts).toEqual([]);
    expect(rebuilt.rebuilt).toEqual([button]);
    expect(rebuilt.catalog[0].integrity, 'the catalog names the deployed bytes').toBe('sha-old');
    const changed = await settleRebuilds(plan, async () => code('0_0_1'), async () => code('0_0_2').replace('the button', 'a new button'));
    expect(changed.conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0']);
  });
});

describe('mosetta version', () => {
  it('raises X.Y.Z at its level', () => {
    expect(nextVersion('0.0.1', 'patch')).toBe('0.0.2');
    expect(nextVersion('0.4.7', 'minor')).toBe('0.5.0');
    expect(nextVersion('1.4.7', 'major')).toBe('2.0.0');
    expect(() => nextVersion('1.0.0-rc.1', 'patch')).toThrow(/not X\.Y\.Z/);
    expect(() => nextVersion('1.0.0', 'huge')).toThrow(/patch, minor, major/);
  });
});
