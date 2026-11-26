// The docs site's pages (tools/docs/sitePages.mjs): the documentation gathered from the code laid
// out as blocks — prose in the tile kit's blocks, anchored headings and code in the site palette's,
// links as `#anchor` on the page and `/<package>#anchor` across pages, Markdown's inline marks in
// the kit's inline grammar.
import { describe, expect, it } from 'vitest';
import { DocIndex, docModuleOf } from '../../build/src/docs.mjs';
import { docsSitePages, guidePageNameOf, guideRouteOf, pageNameOf, plainOf, routeOf, toInline } from '../../../tools/docs/sitePages.mjs';
import { gatherGuides } from '../../../tools/docs/guides.mjs';

interface INode {
  id: string;
  reference: string;
  settings?: Record<string, unknown>;
  children: INode[];
}

const flat = (node: INode): INode[] => [node, ...node.children.flatMap(flat)];

const ROUTING = `/**
 * @doc Route patterns
 *
 * A page's pattern is a path: \`/blog/{slug}\`. See {@link #specificity} and {@link @mosetta/react/useRoute|the hook}.
 *
 * - one
 * - two with snake_case_name
 */
/**
 * @topic Specificity
 * The most specific wins.
 */
/**
 * @pitfall A trailing slash
 * | form | same |
 * |---|---|
 * | \`/a/\` | yes |
 *
 * \`\`\`ts
 * matchRoute('/a', '/a/');
 * \`\`\`
 */
`;
const HOOK = `/**
 * @doc useRoute
 *
 * The route's parameters. Patterns: {@link @mosetta/core/routing#a-trailing-slash}.
 *
 * > a quoted *word*
 */
`;
const HEADING = `/**
 * @doc Heading
 *
 * A heading.
 */
`;

function fixture() {
  const routing = docModuleOf([{ file: 'routing.ts', text: ROUTING }], { owner: '@mosetta/core', slug: 'routing' })!;
  const hook = docModuleOf([{ file: 'useRoute.ts', text: HOOK }], { owner: '@mosetta/react', slug: 'useRoute' })!;
  const heading = docModuleOf([{ file: 'tiles/heading/heading.component.tsx', text: HEADING }], { owner: 'mosetta-ui', slug: 'heading', kind: 'tile' })!;
  const index = new DocIndex();
  for (const m of [routing, hook, heading]) index.add(m);
  const documented = [
    { name: '@mosetta/core', description: 'The core: routes | addresses', palette: null, owners: ['@mosetta/core'], modules: [routing] },
    { name: '@mosetta/react', description: 'React binding', palette: null, owners: ['@mosetta/react'], modules: [hook] },
    { name: '@mosetta/ui-kit-react', description: 'The kit', palette: { brand: 'mosetta-ui', title: 'UI' }, owners: ['@mosetta/ui-kit-react', 'mosetta-ui'], modules: [heading] },
  ];
  return { documented, index, routing, hook, heading };
}

const refs = { ui: (name: string) => `ui:${name}`, docs: (name: string) => `docs:${name}` };

describe('the docs site lays the documentation out as pages', () => {
  it('rewrites Markdown inline marks into the kit\'s grammar', () => {
    expect(toInline('a `b_c` and **d** with *e*, _f_ and [g](#h)')).toBe('a `b_c` and **d** with *e*, *f* and [g](#h)');
    expect(toInline('snake_case_name, 2 * 3 and a [bracket')).toBe('snake\\_case\\_name, 2 \\* 3 and a \\[bracket');
    expect(toInline('**`bold code`** and ``a`b``')).toBe('**`bold code`** and a\\`b');
    expect(toInline('[a_b](/x_y#z)')).toBe('[a\\_b](/x_y#z)');
    expect(plainOf('`mosetta dev` and **bold** [x](#y)')).toBe('mosetta dev and bold x');
  });

  it('names a package\'s page and route after it', () => {
    expect(routeOf({ name: '@mosetta/ui-kit-react' })).toBe('/ui-kit-react');
    expect(pageNameOf({ name: '@mosetta/ui-kit-react' })).toBe('uiKitReact');
    expect(pageNameOf({ name: '@mosetta/i18n-kit' })).toBe('i18nKit');
  });

  it('a page per package and a home page; anchored headings, badges, code, lists, tables, quotes', () => {
    const { documented, index, heading } = fixture();
    const pages = docsSitePages({
      documented, index, refs,
      schemaOf: (m) => (m === heading ? { type: 'object', properties: { level: { type: 'integer', description: 'how big' } }, required: ['level'] } : null),
      generated: 'Generated from `abc`.',
    });
    expect(pages.map((p) => [p.name, p.route])).toEqual([['home', '/'], ['core', '/core'], ['react', '/react'], ['uiKitReact', '/ui-kit-react']]);

    const core = flat(pages[1].layout);
    // ids are unique in the page and apart from the frame's
    expect(new Set(core.map((n) => n.id)).size).toBe(core.length);
    expect(core.every((n) => n.id.startsWith('doc-'))).toBe(true);
    const headings = core.filter((n) => n.reference === 'docs:anchorHeading').map((n) => n.settings);
    expect(headings).toEqual([
      { text: '@mosetta/core', level: 1, anchor: '', badge: 'none' },
      { text: 'Route patterns', level: 2, anchor: 'routing', badge: 'none' },
      { text: 'Specificity', level: 3, anchor: 'routing--specificity', badge: 'none' },
      { text: 'A trailing slash', level: 3, anchor: 'routing--a-trailing-slash', badge: 'pitfall' },
    ]);
    const texts = core.filter((n) => n.reference === 'ui:text').map((n) => n.settings!.text);
    // a link on the page is a bare anchor, one to another package names its page
    expect(texts).toContain('A page\'s pattern is a path: `/blog/{slug}`. See [specificity](#routing--specificity) and [the hook](/react#useroute).');
    expect(texts).toContain('`@mosetta/core/routing` — `src/routing.ts`');
    const list = core.find((n) => n.reference === 'ui:list')!;
    expect(list.settings).toEqual({ ordered: false });
    expect(list.children.map((n) => n.settings!.text)).toEqual(['one', 'two with snake\\_case\\_name']);
    expect(core.find((n) => n.reference === 'ui:table')!.settings).toEqual({ text: 'form | same\n`/a/` | yes', header: true });
    expect(core.find((n) => n.reference === 'docs:code')!.settings).toEqual({ code: 'matchRoute(\'/a\', \'/a/\');', language: 'ts' });

    // the navigation: home, every package, the open package's modules
    const nav = pages[1].layout.children[0];
    expect(flat(nav).filter((n) => n.reference === 'ui:link').map((n) => [n.settings!.text, n.settings!.href])).toEqual([
      ['mosetta docs', '/'], ['@mosetta/core', '/core'], ['Route patterns', '#routing'], ['@mosetta/react', '/react'], ['@mosetta/ui-kit-react', '/ui-kit-react'],
    ]);

    const react = flat(pages[2].layout);
    expect(react.find((n) => n.reference === 'ui:text' && String(n.settings!.text).startsWith('The route'))!.settings!.text)
      .toBe('The route\'s parameters. Patterns: [routing › a-trailing-slash](/core#routing--a-trailing-slash).');
    const quote = react.find((n) => n.reference === 'ui:quote')!;
    expect(quote.children.map((n) => n.settings!.text)).toEqual(['a quoted *word*']);

    // a tile's page: its palette, its settings as a table under its own anchor
    const kit = flat(pages[3].layout);
    expect(kit.find((n) => n.reference === 'ui:text' && String(n.settings!.text).startsWith('Its tile'))!.settings!.text)
      .toBe('Its tile palette is **mosetta-ui** (UI): a block\'s address is `mosetta-ui/<block>`.');
    expect(kit.find((n) => n.settings?.anchor === 'heading--settings')!.settings!.text).toBe('Settings');
    expect(String(kit.filter((n) => n.reference === 'ui:table').at(-1)!.settings!.text)).toContain('`level`');

    // home: a table of the packages, a pipe in a description kept inside its cell
    const home = flat(pages[0].layout);
    expect(home.find((n) => n.reference === 'ui:table')!.settings!.text).toBe([
      'Package | What it is | Modules',
      '[@mosetta/core](/core) | The core: routes \\| addresses | 1',
      '[@mosetta/react](/react) | React binding | 1',
      '[@mosetta/ui-kit-react](/ui-kit-react) | The kit | 1',
    ].join('\n'));
    expect(home.some((n) => n.settings?.text === 'Generated from `abc`.')).toBe(true);
  });

  it('refuses a page where two parts would land on one anchor', () => {
    const { index } = fixture();
    const one = docModuleOf([{ file: 'a.ts', text: '/**\n * @doc A\n */\n' }], { owner: '@mosetta/x', slug: 'a' })!;
    const two = docModuleOf([{ file: 'tiles/a/a.component.tsx', text: '/**\n * @doc A\n */\n' }], { owner: 'x-ui', slug: 'a', kind: 'tile' })!;
    const documented = [{ name: '@mosetta/x', description: '', palette: { brand: 'x-ui' }, owners: ['@mosetta/x', 'x-ui'], modules: [one, two] }];
    expect(() => docsSitePages({ documented, index, refs })).toThrow('@mosetta/x: two parts of its page land on #a');
  });

  it('lays out conceptual guides alongside package reference with sidebar section anchors', () => {
    const { documented, index } = fixture();
    const guides = gatherGuides();
    expect(guides.map((g) => g.slug)).toEqual(['why-mosetta', 'how-it-works', 'quick-start', 'compare', 'self-hosting-and-platform']);
    expect(guideRouteOf(guides[0])).toBe('/why-mosetta');
    expect(guidePageNameOf(guides[0])).toBe('whyMosetta');

    const pages = docsSitePages({ documented, index, refs, guides });
    expect(pages.slice(0, 6).map((p) => [p.name, p.route])).toEqual([
      ['home', '/'],
      ['whyMosetta', '/why-mosetta'],
      ['howItWorks', '/how-it-works'],
      ['quickStart', '/quick-start'],
      ['compare', '/compare'],
      ['selfHostingAndPlatform', '/self-hosting-and-platform'],
    ]);

    const whyNodes = flat(pages[1].layout);
    expect(whyNodes.some((n) => n.reference === 'docs:anchorHeading' && n.settings?.anchor === 'the-hidden-tax-of-monolithic-websites')).toBe(true);
    const homeNodes = flat(pages[0].layout);
    expect(homeNodes.some((n) => n.reference === 'docs:anchorHeading' && n.settings?.anchor === 'start-here')).toBe(true);
  });
});
