// deploy upload order: every artifact before the catalogs, the private aggregate last. A catalog
// published before its artifacts lets a page pin bytes that are not uploaded yet.
import { describe, expect, it } from 'vitest';
import { uploadPhases } from '../../cli/src/deploy.mjs';

const f = (key) => ({ file: `/dist/${key}`, key });

describe('deploy upload phases', () => {
  it('uploads artifacts first and the catalogs last, the private aggregate at the very end', () => {
    const phases = uploadPhases(
      [f('modules.json'), f('modules/a/a.js'), f('modules/a/a.json')],
      [f('modules.json'), f('defaultRouter.js')],
    );
    expect(phases.map((p) => [p.store, p.files.map((x) => x.key)])).toEqual([
      ['public-code', ['modules/a/a.js', 'modules/a/a.json']],
      ['private-code', ['defaultRouter.js']],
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
