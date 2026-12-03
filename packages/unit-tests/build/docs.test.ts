// Documentation from the code (@mosetta/build/docs): the five tags open a doc comment, every
// other comment stays with the code; sections get anchors from their titles; links resolve against
// an index of modules by address, same-owner path or unique name; Markdown comes out with explicit
// anchors; a block's settings schema becomes a table.
import { describe, expect, it } from 'vitest';
import {
  DocIndex, docModuleOf, linksIn, parseDocComments, renderLinks, renderModule, renderPackageDocs, renderPaletteDocs,
  scanDocModules, settingsTable, slugOf, summaryOf, tileDocHref, tileDocModule,
} from '../../build/src/docs.mjs';

const ROUTING = `import x from 'y';

// What the browser and the server share about addresses — for whoever edits this file.

/**
 * @doc Route patterns
 *
 * A page's pattern is a path with parameters: \`/blog/{slug}\`, \`/files/{...path}\`. Matching
 * never reads page documents. See {@link #specificity} and {@link @mosetta/react/hooks/useRoute|useRoute}.
 */
export const DOCUMENT_QUERY_PARAM = '__mosetta_doc';

/** the query parameter that asks for the document — an ordinary comment */
export const other = 1;

/**
 * @topic Specificity
 * When several routes match, the most specific wins:
 *
 * \`\`\`ts
 * matchRoute('/blog/{slug}', '/blog/hello'); // { slug: 'hello' }
 * \`\`\`
 */
/** @pitfall A trailing slash
 * \`/blog/\` and \`/blog\` are one address.
 */
/**
 * @howto
 * no title here
 */
`;

const fakeFs = (files: Record<string, string>) => ({
  exists: (p: string) => Object.keys(files).some((f) => f === p || f.startsWith(`${p}/`)),
  readFile: (p: string) => {
    if (!(p in files)) throw new Error(`no ${p}`);
    return files[p];
  },
  readDir: (dir: string) => {
    const names = new Map<string, boolean>();
    for (const f of Object.keys(files)) {
      if (!f.startsWith(`${dir}/`)) continue;
      const rest = f.slice(dir.length + 1);
      const head = rest.split('/')[0];
      names.set(head, rest.includes('/'));
    }
    return [...names].map(([name, isDirectory]) => ({ name, isDirectory }));
  },
});

describe('doc comments', () => {
  it('a comment opening with a tag is documentation, any other comment is not; sections carry anchors; problems are named with lines', () => {
    const parsed = parseDocComments(ROUTING);
    expect(parsed.doc).toMatchObject({ title: 'Route patterns', line: 5 });
    expect(parsed.doc!.body).toMatch(/^A page's pattern is a path/);
    expect(parsed.doc!.body).not.toContain('*');
    expect(parsed.sections.map((s) => [s.kind, s.title, s.anchor])).toEqual([['topic', 'Specificity', 'specificity'], ['pitfall', 'A trailing slash', 'a-trailing-slash']]);
    expect(parsed.sections[0].body).toContain('```ts\nmatchRoute');
    expect(parsed.sections[1].body, 'a tag on the opening line, the body from the next').toBe('`/blog/` and `/blog` are one address.');
    expect(parsed.problems).toEqual([{ line: 27, message: '@howto needs a title on its line' }]);
  });

  it('a second @doc is a problem, two sections with one anchor too', () => {
    const parsed = parseDocComments('/** @doc One */\n/** @doc Two */\n/** @topic Same */\n/** @howto same! */');
    expect(parsed.doc!.title).toBe('One');
    expect(parsed.problems.map((p) => p.message)).toEqual([
      expect.stringContaining('a second @doc'),
      expect.stringContaining('share the anchor #same'),
    ]);
  });

  it('slugs, summaries and links', () => {
    expect(slugOf('How to: place a Block — twice!')).toBe('how-to-place-a-block-twice');
    expect(slugOf('Übersicht')).toBe('ubersicht');
    expect(summaryOf('First sentence here. Second one.\n\nAnother paragraph.')).toBe('First sentence here.');
    expect(summaryOf('```ts\ncode\n```\n\nAfter the code it says so')).toBe('After the code it says so');
    expect(summaryOf('')).toBe('');
    expect(linksIn('see {@link #a}, {@link b/c#d | words here } and {@link @s/p/m}')).toEqual([
      { target: '#a', text: null, raw: '{@link #a}' },
      { target: 'b/c#d', text: 'words here', raw: '{@link b/c#d | words here }' },
      { target: '@s/p/m', text: null, raw: '{@link @s/p/m}' },
    ]);
  });
});

describe('modules and the index', () => {
  const index = new DocIndex();
  const core = scanDocModules(fakeFs({
    '/core/src/routing.ts': ROUTING,
    '/core/src/models/pageModels.ts': '/** @doc Pages\nA page. */',
    '/core/src/plain.ts': '// nothing documented\nexport const a = 1;',
    '/core/src/node_modules/x/index.ts': '/** @doc Not ours */',
    '/core/src/routing.test.ts': '/** @doc Not this either */',
  }), '/core/src', { owner: '@mosetta/core' });
  const react = scanDocModules(fakeFs({ '/react/src/hooks/useRoute.ts': '/** @doc useRoute\nThe route of the page, see {@link @mosetta/core/routing#specificity}. */' }), '/react/src', { owner: '@mosetta/react' });
  for (const m of [...core, ...react]) index.add(m);

  it('a source walk makes one module per documented file, addressed by its path, skipping tests and installed packages', () => {
    expect(core.map((m) => [m.address, m.slug, m.name, m.title])).toEqual([
      ['@mosetta/core/models/pageModels', 'models/pageModels', 'pageModels', 'Pages'],
      ['@mosetta/core/routing', 'routing', 'routing', 'Route patterns'],
    ]);
    expect(core[1].summary).toBe('A page\'s pattern is a path with parameters: `/blog/{slug}`, `/files/{...path}`.');
  });

  it('links resolve by address, by a path within the owner, by an anchor alone and by a unique name; the rest is told why not', () => {
    const routing = index.modules.get('@mosetta/core/routing')!;
    expect(index.resolve('#specificity', routing)).toMatchObject({ section: { anchor: 'specificity' } });
    expect(index.resolve('routing#specificity', index.modules.get('@mosetta/core/models/pageModels'))).toMatchObject({ module: { address: '@mosetta/core/routing' }, section: { anchor: 'specificity' } });
    expect(index.resolve('@mosetta/react/hooks/useRoute')).toMatchObject({ module: { title: 'useRoute' }, section: null });
    expect(index.resolve('useRoute', routing)).toMatchObject({ module: { address: '@mosetta/react/hooks/useRoute' } });
    expect(index.resolve('#nowhere', routing).error).toContain('has no section #nowhere — it has #specificity, #a-trailing-slash');
    expect(index.resolve('nothing').error).toContain('no module nothing is documented');
    expect(index.resolve('#x').error).toContain('an anchor alone');
  });

  it('the index names what is wrong: the modules\' own problems, broken links, internal notes in published text', () => {
    const broken = new DocIndex();
    broken.add(docModuleOf([{ file: 'a.ts', text: '/** @doc A\nSee {@link #gone} and ADR-0077 in docs/decisions/x.md. */\n/** @topic Here\nfine */' }], { owner: 'p', slug: 'a' }));
    const problems = broken.problems();
    expect(problems.map((p) => p.message)).toEqual([
      '{@link #gone}: p/a has no section #gone — it has #here',
      '"ADR-0077" names the repository\'s internal notes — published text stands on its own',
    ]);
    expect(index.problems()).toEqual([expect.objectContaining({ address: '@mosetta/core/routing', message: '@howto needs a title on its line' })]);
  });

  it('a tile is one module out of its sides, the component\'s @doc first; a tile without doc comments is none', () => {
    const fs = fakeFs({
      '/kit/tiles/heading/heading.settings.ts': '/** @topic Levels\nOne to four. */',
      '/kit/tiles/heading/heading.component.tsx': '/** @doc Heading\nA heading of the page. */',
      '/kit/tiles/heading/heading.editor.tsx': '/** @doc Heading editor */',
      '/kit/tiles/heading/heading.icon.svg': '<svg/>',
      '/kit/tiles/text/text.component.tsx': '// plain',
    });
    const { module, files } = tileDocModule(fs, '/kit/tiles/heading', { brand: '@mosetta/ui-kit-react', name: 'heading' });
    expect(files.map((f: string) => f.split('/').pop())).toEqual(['heading.component.tsx', 'heading.settings.ts', 'heading.editor.tsx']);
    expect(module).toMatchObject({ kind: 'tile', address: '@mosetta/ui-kit-react/heading', title: 'Heading', summary: 'A heading of the page.' });
    expect(module!.sections.map((s) => s.title)).toEqual(['Levels']);
    expect(module!.problems.map((p) => p.message)).toEqual([expect.stringContaining('heading.component.tsx already opens')]);
    expect(tileDocModule(fs, '/kit/tiles/text', { brand: '@mosetta/ui-kit-react', name: 'text' }).module).toBeNull();
  });

  it('orders nested tile facet files by tileBase ahead of alphabetical helper files in tileDocModule', () => {
    const fs = fakeFs({
      '/kit/tiles/forms/button/alpha.ts': 'export const helper = 1;\n',
      '/kit/tiles/forms/button/button.settings.ts': '/** @topic Label\nButton label. */',
      '/kit/tiles/forms/button/button.component.tsx': '/** @doc Button\nA nested button. */',
      '/kit/tiles/forms/button/button.editor.tsx': '/** @topic Editor\nEditor controls. */',
    });
    const { module, files } = tileDocModule(fs, '/kit/tiles/forms/button', { brand: '@acme/ui', name: 'forms/button' });
    expect(files.map((f: string) => f.split('/').pop())).toEqual([
      'button.component.tsx',
      'button.settings.ts',
      'button.editor.tsx',
      'alpha.ts',
    ]);
    expect(module).toMatchObject({ kind: 'tile', address: '@acme/ui/forms/button', title: 'Button' });
  });

  it('supports explicit Form 2 files in tileDocModule and computes multi-segment relative links in tileDocHref', () => {
    const fs = fakeFs({
      '/kit/src/postList/view.tsx': '/** @doc Post list\nSee {@link forms/button#styling} and {@link @mosetta/ui/card}. */',
      '/kit/src/postList/settings.ts': '/** @topic Limit\nMax items. */',
      '/kit/src/forms/button/index.tsx': '/** @doc Button\nA button. */\n/** @topic Styling\nColors. */',
      '/other/src/card/view.tsx': '/** @doc Card\nA card. */',
      '/acme/src/badge/view.tsx': '/** @doc Badge\nA badge. */',
    });
    const postList = tileDocModule(fs, '/kit/src/postList', {
      brand: '@mosetta/blog-kit',
      name: 'post-list',
      files: ['/kit/src/postList/view.tsx', '/kit/src/postList/settings.ts'],
    }).module!;
    const button = tileDocModule(fs, '/kit/src/forms/button', {
      brand: '@mosetta/blog-kit',
      name: 'forms/button',
      files: ['/kit/src/forms/button/index.tsx'],
    }).module!;
    const card = tileDocModule(fs, '/other/src/card', {
      brand: '@mosetta/ui',
      name: 'card',
      files: ['/other/src/card/view.tsx'],
    }).module!;
    const badge = tileDocModule(fs, '/acme/src/badge', {
      brand: '@acme/kit',
      name: 'badge',
      files: ['/acme/src/badge/view.tsx'],
    }).module!;

    const index = new DocIndex().add(postList).add(button).add(card).add(badge);
    const paths = new Map([
      [postList.address, '@mosetta/blog-kit@0.0.6/post-list/doc.md'],
      [button.address, '@mosetta/blog-kit@0.0.6/forms/button/doc.md'],
      [card.address, '@mosetta/ui@0.0.9/card/doc.md'],
      [badge.address, '@acme/kit@0.1.0/badge/doc.md'],
    ]);
    const href = tileDocHref(index, (m: { address: string }) => paths.get(m.address)!)(postList);

    expect(href('forms/button#styling')).toBe('../forms/button/doc.md#styling');
    expect(href('@mosetta/ui/card')).toBe('../../ui@0.0.9/card/doc.md');
    expect(href('@acme/kit/badge')).toBe('../../../@acme/kit@0.1.0/badge/doc.md');
    expect(href('#limit')).toBe('#limit');
  });
});

describe('rendering', () => {
  it('a module: heading, body, sections by kind with anchors; links resolved or left as addresses', () => {
    const module = docModuleOf([{ file: 'r.ts', text: ROUTING }], { owner: '@mosetta/core', slug: 'routing' })!;
    const md = renderModule(module, { level: 2, id: (m, s) => (s ? `${m.slug}--${s.anchor}` : m.slug), href: (t) => (t === '#specificity' ? '#routing--specificity' : null) });
    expect(md).toContain('<a id="routing" name="routing"></a>\n## Route patterns\n');
    expect(md).toContain('See [specificity](#routing--specificity) and useRoute (`@mosetta/react/hooks/useRoute`).');
    expect(md).toContain('<a id="routing--specificity" name="routing--specificity"></a>\n### Specificity\n');
    expect(md).toContain('### Pitfall: A trailing slash\n');
    expect(renderLinks('{@link a/b#c}', () => null)).toBe('`a/b#c`');
    expect(renderLinks('{@link a/b#c}', () => '/x#c')).toBe('[b › c](/x#c)');
  });

  it('headings inside a body move under their section', () => {
    const module = docModuleOf([{ file: 'r.ts', text: '/** @doc T\n# Inside\n```\n# not a heading\n```\n */' }], { owner: 'p', slug: 'm' })!;
    const md = renderModule(module, { level: 2 });
    expect(md).toContain('\n### Inside\n');
    expect(md).toContain('```\n# not a heading\n```');
  });

  it('a package document: name, description, contents, modules in order, in-package links on anchors', () => {
    const index = new DocIndex();
    for (const m of scanDocModules(fakeFs({ '/c/src/routing.ts': ROUTING, '/c/src/models/pageModels.ts': '/** @doc Pages\nA page, see {@link routing#specificity|how routes match}. */' }), '/c/src', { owner: '@mosetta/core' })) index.add(m);
    const md = renderPackageDocs({ name: '@mosetta/core', description: 'Core models.', note: 'Generated.' }, index);
    expect(md.startsWith('# @mosetta/core\n\nCore models.\n\n> Generated.\n\n## Contents\n\n- [Pages](#models-pagemodels) — A page, see [how routes match](#routing--specificity).\n- [Route patterns](#routing) — ')).toBe(true);
    expect(md).toContain('[how routes match](#routing--specificity)');
    expect(md).toContain('<a id="routing--specificity" name="routing--specificity"></a>\n### Specificity');
    expect(md, 'a link out of the package keeps its address').toContain('useRoute (`@mosetta/react/hooks/useRoute`)');
  });

  it('a palette page lists its blocks with a line each and links to the documented ones', () => {
    const md = renderPaletteDocs({ title: 'UI kit', description: 'Everyday blocks.', version: '0.0.5' }, [
      { name: 'heading', title: 'Heading', summary: 'A heading | of the page.' },
      { name: 'text', title: 'text', summary: '' },
    ], (b: { name: string }) => (b.name === 'heading' ? '../h/h.doc.md' : null));
    expect(md).toBe('# UI kit\n\nVersion 0.0.5.\n\nEveryday blocks.\n\n## Blocks\n\n| block | about |\n|---|---|\n| [heading](../h/h.doc.md) | A heading \\| of the page. |\n| `text` |  |\n');
  });

  it('a settings schema as a table: name, type with marks, description', () => {
    const table = settingsTable({
      type: 'object',
      required: ['text', 'level'],
      properties: {
        text: { type: 'string', bindable: 'text', description: 'the words' },
        level: { enum: [1, 2, 3, 4], description: 'h1…h4' },
        tags: { type: 'array', items: { type: 'string' } },
        styles: { type: 'object', description: 'per part | state' },
      },
    });
    expect(table).toBe([
      '| setting | type | what it is |',
      '|---|---|---|',
      '| `text` | string, may be a translation reference | the words |',
      '| `level` | one of `1`, `2`, `3`, `4` | h1…h4 |',
      '| `tags` | array of string, optional |  |',
      '| `styles` | object, optional | per part \\| state |',
    ].join('\n'));
    expect(settingsTable(undefined)).toBe('');
    expect(settingsTable({ type: 'string' })).toBe('');
  });
});
