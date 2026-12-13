// A distribution names itself in the catalog: one entity per library that brings
// blocks — its title, description, icon, cover and where its source lives, from its package.json#mosetta
// with package.json behind the description and the source. A block's icon is `<name>.icon.svg`
// beside its module, shipped under a name of its content; what it keeps in its settings is
// `<name>.settings.ts`, put into its entry as JSON Schema by a host that runs code at build time.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build, changesOf, sourceLinkOf } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_REPOSITORY, KIT_VERSION } from './harness/editorVersion.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('distributions in the catalog', () => {
  let state = null;
  let catalog = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
    catalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
  }, COLD_BUILD_TIMEOUT);

  const UI_DIST_ID = `@mosetta/ui-kit-react@${KIT_VERSION}/__palette__/distribution`;
  const UI_DIST_DIR = `public/@mosetta/ui-kit-react@${KIT_VERSION}`;

  it('a library that brings blocks is an entity of its own: what it calls itself, its pictures, its source', () => {
    const ui = catalog.find((d) => d.id === UI_DIST_ID);
    expect(sourceLinkOf(KIT_REPOSITORY)).toMatch(/^https:\/\/github\.com\/mosetta\//);
    expect(ui).toMatchObject({
      reference: { namespace: '@mosetta/ui-kit-react', name: '@mosetta/ui-kit-react', type: 'distribution', version: KIT_VERSION },
      title: 'UI kit',
      source: sourceLinkOf(KIT_REPOSITORY),
    });
    expect(ui.description, 'from its package.json#mosetta').toMatch(/everyday blocks/);
    expect(ui.icon).toMatch(/^icon\.[0-9a-f]{10}\.svg$/);
    expect(ui.cover).toMatch(/^cover\.[0-9a-f]{10}\.svg$/);
    expect(state.fs.get(`${UI_DIST_DIR}/${ui.icon}`), 'the files ship in its folder').toBeTruthy();
    expect(state.fs.get(`${UI_DIST_DIR}/${ui.cover}`)).toBeTruthy();
    expect(state.fs.get(`${UI_DIST_DIR}/distribution.json`), 'and its descriptor beside them').toBeTruthy();
  });

  it('an app with blocks of its own is one too — named by its namespace when it says nothing', () => {
    const app = catalog.find((d) => d.reference.type === 'distribution' && d.reference.namespace === '@fixture/renderapp');
    expect(app).toMatchObject({ title: '@fixture/renderapp' });
    expect(app.icon, 'no pictures it did not give').toBeUndefined();
  });

  const HEADING = `@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`;
  const HEADING_DIR = `public/@mosetta/ui-kit-react@${KIT_VERSION}/heading`;

  it('a block wears the icon beside its module, under a name of its content', () => {
    const heading = catalog.find((d) => d.id === HEADING);
    expect(heading.icon).toMatch(/^component\.icon\.[0-9a-f]{10}\.svg$/);
    expect(String(state.fs.get(`${HEADING_DIR}/${heading.icon}`))).toContain('<svg');
  });

  it('a block that describes its settings carries their JSON Schema — read only where the host runs code at build time', async () => {
    expect(catalog.find((d) => d.id === HEADING).settings, 'a host that runs nothing: no schema, nothing breaks').toBeUndefined();
    expect(catalog.find((d) => d.id === HEADING).hasSettings).toBeUndefined();
    const logged = [];
    const described = await build(root, { ...nodeBinding, evaluate: evaluateModule, log: (line) => logged.push(line) });
    const heading = readThreeTierCatalogFromMemFs(described.fs, 'public').find((d) => d.id === HEADING);
    expect(heading.settings, 'manifest strips heavy settings schema into the per-tile descriptor').toBeUndefined();
    expect(heading.hasSettings, 'manifest marks that settings live in heading.component.json').toBe(true);
    const perTile = JSON.parse(String(described.fs.get(`${HEADING_DIR}/heading.component.json`)));
    expect(perTile.settings).toMatchObject({
      type: 'object',
      required: ['text', 'level'],
      properties: { text: { type: 'string', bindable: 'text' }, level: { enum: [1, 2, 3, 4] }, styles: { type: 'object' } },
    });
    expect(logged.some((line) => /settings schema/.test(line)), 'nothing to say when they were read').toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('a block\'s page ships beside it from the doc comments of its sides, named by `doc`; the palette has a page of its blocks', async () => {
    const heading = catalog.find((d) => d.id === HEADING);
    expect(heading.doc).toBe('doc.md');
    const page = String(state.fs.get(`${HEADING_DIR}/${heading.doc}`));
    expect(page.startsWith('# Heading\n\nOne line of words at one of four levels')).toBe(true);
    expect(page).toContain('<a id="restyling" name="restyling"></a>\n## Restyling\n');
    expect(page).toContain('## Pitfall: One title per page\n');
    expect(page, 'no settings table where the host read no schema').not.toContain('## Settings');
    const described = await build(root, { ...nodeBinding, evaluate: evaluateModule, log: () => {} });
    const withSettings = String(described.fs.get(`${HEADING_DIR}/${heading.doc}`));
    expect(withSettings).toContain('## Settings\n\nA heading: one line of words at one of four levels\n\n| setting | type | what it is |\n|---|---|---|\n| `text` | string, may be a translation reference | ');
    expect(withSettings).toContain('| `level` | one of `1`, `2`, `3`, `4` | ');
    const text = catalog.find((d) => d.reference.namespace === '@mosetta/ui-kit-react' && d.reference.name === 'text' && d.reference.type === 'component');
    expect(text.doc, 'every block of the kit documents itself').toBe('doc.md');
    const hello = catalog.find((d) => d.reference.namespace === '@fixture/renderapp' && d.reference.name === 'hello' && d.reference.type === 'component');
    expect(hello.doc, 'a block whose sides say nothing has no page').toBeUndefined();

    const ui = catalog.find((d) => d.id === UI_DIST_ID);
    expect(ui.doc).toBe('doc.md');
    const palette = String(described.fs.get(`${UI_DIST_DIR}/doc.md`));
    expect(palette.startsWith(`# UI kit\n\nVersion ${KIT_VERSION}.\n\n`)).toBe(true);
    expect(palette).toContain('| [heading](heading/doc.md) | One line of words at one of four levels: 1 is the page\'s title (one per page), 2 a section, 3 and 4 smaller parts. |');
    expect(palette, 'every block of the kit links to its page').toContain('| [text](text/doc.md) | ');
    // an undocumented block, listed by its schema's line without a link, is the unit tests' (build/docs.test.ts)
    expect(String(state.fs.get(`${UI_DIST_DIR}/doc.md`)), 'where no schema was read, the line is the page\'s own').toMatch(/\| \[text\]\([^)]+\) \| \S/);
  }, COLD_BUILD_TIMEOUT);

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
