// A distribution names itself in the catalog (ADR-0059): one entity per library that brings
// blocks — its title, description, icon, cover and where its source lives, from its mosetta.json
// with package.json behind the description and the source. A block's icon is `<name>.icon.svg`
// beside its module, shipped under a name of its content.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build, changesOf, sourceLinkOf } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_VERSION } from './harness/editorVersion.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('distributions in the catalog', () => {
  let state = null;
  let catalog = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
    catalog = JSON.parse(state.fs.get('public/modules.json'));
  }, 120_000);

  it('a library that brings blocks is an entity of its own: what it calls itself, its pictures, its source', () => {
    const ui = catalog.find((d) => d.id === `_ns_mosetta-ui_t_distribution_n_mosetta-ui_v_${KIT_VERSION.replace(/\./g, '_')}`);
    expect(ui).toMatchObject({
      reference: { namespace: 'mosetta-ui', name: 'mosetta-ui', type: 'distribution', version: KIT_VERSION },
      title: 'UI kit',
      source: 'https://github.com/mosetta/mosetta/tree/HEAD/packages/ui-kit-react',
    });
    expect(ui.description, 'from its mosetta.json').toMatch(/everyday blocks/);
    expect(ui.icon).toMatch(/^icon\.[0-9a-f]{10}\.svg$/);
    expect(ui.cover).toMatch(/^cover\.[0-9a-f]{10}\.svg$/);
    expect(state.fs.get(`public/modules/${ui.id}/${ui.icon}`), 'the files ship in its folder').toBeTruthy();
    expect(state.fs.get(`public/modules/${ui.id}/${ui.cover}`)).toBeTruthy();
    expect(state.fs.get(`public/modules/${ui.id}/${ui.id}.json`), 'and its descriptor beside them').toBeTruthy();
  });

  it('an app with blocks of its own is one too — named by its namespace when it says nothing', () => {
    const app = catalog.find((d) => d.reference.type === 'distribution' && d.reference.namespace === 'renderfx');
    expect(app).toMatchObject({ title: 'renderfx' });
    expect(app.icon, 'no pictures it did not give').toBeUndefined();
  });

  it('a block wears the icon beside its module, under a name of its content', () => {
    const heading = catalog.find((d) => d.id === '_ns_mosetta-ui_t_component_n_heading_v_0_0_2');
    expect(heading.icon).toMatch(/^_ns_mosetta-ui_t_component_n_heading_v_0_0_2\.icon\.[0-9a-f]{10}\.svg$/);
    expect(String(state.fs.get(`public/modules/${heading.id}/${heading.icon}`))).toContain('<svg');
  });

  it('a repository field becomes a link to the package\'s folder', () => {
    expect(sourceLinkOf({ type: 'git', url: 'git+https://github.com/o/r.git', directory: 'packages/kit/' })).toBe('https://github.com/o/r/tree/HEAD/packages/kit');
    expect(sourceLinkOf('git@github.com:o/r.git')).toBe('https://github.com/o/r');
    expect(sourceLinkOf({ url: 'ssh://example/r' }), 'not a web address: no link').toBeNull();
    expect(sourceLinkOf(undefined)).toBeNull();
  });

  it('a version says what it changed: its section of the CHANGELOG, up to the next version', () => {
    const changelog = '# @acme/kit\n\n## 1.2.0\n\n### Minor Changes\n\n- buttons got a ghost look\n\n## 1.1.0\n\n- the first\n';
    const fileSystem = { exists: () => true, readFile: () => changelog };
    expect(changesOf(fileSystem, { dir: '/kit', version: '1.2.0' })).toBe('### Minor Changes\n\n- buttons got a ghost look');
    expect(changesOf(fileSystem, { dir: '/kit', version: '1.1.0' })).toBe('- the first');
    expect(changesOf(fileSystem, { dir: '/kit', version: '1.3.0' }), 'a version it does not name').toBeUndefined();
    expect(changesOf({ exists: () => false }, { dir: '/kit', version: '1.2.0' }), 'no CHANGELOG').toBeUndefined();
  });
});
