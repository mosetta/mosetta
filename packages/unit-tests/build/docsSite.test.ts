// The docs site's pages (tools/docs/sitePages.mjs): Fumadocs-inspired `docs:docsShell` pages,
// grouped sidebar navigation, `⌘K` search index, right-hand TOC, Prev/Next cards, Copy Markdown,
// home hero + card grids, syntax-highlighted code/tabs/steps, live tile previews, and diagrams.
import { describe, expect, it } from 'vitest';
import { DocIndex, docModuleOf } from '../../build/src/docs.mjs';
import { resolveDiagramAsset } from '../../../tools/docs/assets.mjs';
import { collectDiagramAssets, docsSitePages, guidePageNameOf, guideRouteOf, pageNameOf, plainOf, routeOf, toInline } from '../../../tools/docs/sitePages.mjs';
import { gatherGuides } from '../../../tools/docs/guides.mjs';
import { LiveExamplePropsCodec } from '../../../apps/docs/tiles/liveExample/liveExampleCommon';
import { DocsShellCodec } from '../../../apps/docs/tiles/docsShell/docsShellCommon';
import { SyntaxHighlighter } from '../../../apps/docs/tiles/code/codeCommon';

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
  const heading = docModuleOf([{ file: 'tiles/heading/heading.component.tsx', text: HEADING }], { owner: '@mosetta/ui-kit-react', slug: 'heading', kind: 'tile' })!;
  const index = new DocIndex();
  for (const m of [routing, hook, heading]) index.add(m);
  const documented = [
    { name: '@mosetta/core', description: 'The core: routes | addresses', palette: null, owners: ['@mosetta/core'], modules: [routing] },
    { name: '@mosetta/react', description: 'React binding', palette: null, owners: ['@mosetta/react'], modules: [hook] },
    { name: '@mosetta/ui-kit-react', description: 'The kit', palette: { title: 'UI' }, owners: ['@mosetta/ui-kit-react'], modules: [heading] },
  ];
  return { documented, index, routing, hook, heading };
}

const refs = { ui: (name: string) => `ui:${name}`, docs: (name: string) => `docs:${name}` };

describe('the docs site lays the documentation out as Fumadocs pages', () => {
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

  it('wraps every page in docsShell with grouped sidebar, TOC, search index, and Prev/Next links', () => {
    const { documented, index, heading } = fixture();
    const pages = docsSitePages({
      documented, index, refs,
      schemaOf: (m) => (m === heading ? { type: 'object', properties: { level: { type: 'integer', description: 'how big' } }, required: ['level'] } : null),
      generated: 'Generated from `abc`.',
    });
    expect(pages.map((p) => [p.name, p.route])).toEqual([['home', '/'], ['core', '/core'], ['react', '/react'], ['uiKitReact', '/ui-kit-react']]);

    const coreShell = pages[1].layout;
    expect(coreShell.reference).toBe('docs:docsShell');
    expect(coreShell.settings?.layoutMode).toBe('doc');
    expect(coreShell.settings?.activePath).toBe('/core');
    expect(JSON.parse(String(coreShell.settings?.sidebarJson))).toEqual([
      {
        label: 'Packages',
        items: [
          { title: '@mosetta/core', href: '/core' },
          { title: '@mosetta/react', href: '/react' },
          { title: '@mosetta/ui-kit-react', href: '/ui-kit-react', badge: 'palette' },
        ],
      },
    ]);
    expect(JSON.parse(String(coreShell.settings?.tocJson))).toEqual([
      { title: 'Route patterns', anchor: 'routing', level: 2 },
      { title: 'Specificity', anchor: 'routing--specificity', level: 3 },
      { title: 'A trailing slash', anchor: 'routing--a-trailing-slash', level: 3 },
    ]);
    expect(coreShell.settings?.prevJson).toBe('');
    expect(JSON.parse(String(coreShell.settings?.nextJson))).toEqual({ title: '@mosetta/react', href: '/react', group: 'Packages' });
    expect(String(coreShell.settings?.markdownSource)).toContain('# @mosetta/core');

    const core = flat(coreShell);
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
    expect(texts).toContain('A page\'s pattern is a path: `/blog/{slug}`. See [specificity](#routing--specificity) and [the hook](/react#useroute).');
    expect(texts).toContain('`@mosetta/core/routing` — `src/routing.ts`');
    const list = core.find((n) => n.reference === 'ui:list')!;
    expect(list.settings).toEqual({ ordered: false });
    expect(list.children.map((n) => n.settings!.text)).toEqual(['one', 'two with snake\\_case\\_name']);
    expect(core.find((n) => n.reference === 'ui:table')!.settings).toEqual({ text: 'form | same\n`/a/` | yes', header: true });
    expect(core.find((n) => n.reference === 'docs:code')!.settings).toEqual({ code: 'matchRoute(\'/a\', \'/a/\');', language: 'ts' });

    const react = flat(pages[2].layout);
    expect(react.find((n) => n.reference === 'ui:text' && String(n.settings!.text).startsWith('The route'))!.settings!.text)
      .toBe('The route\'s parameters. Patterns: [routing › a-trailing-slash](/core#routing--a-trailing-slash).');
    const quote = react.find((n) => n.reference === 'ui:quote')!;
    expect(quote.children.map((n) => n.settings!.text)).toEqual(['a quoted *word*']);

    const kit = flat(pages[3].layout);
    expect(kit.find((n) => n.reference === 'ui:text' && String(n.settings!.text).startsWith('Its tile'))!.settings!.text)
      .toBe('Its tile palette is **@mosetta/ui-kit-react** (UI): a block\'s address is `@mosetta/ui-kit-react/<block>`.');
    expect(kit.find((n) => n.settings?.anchor === 'heading--settings')!.settings!.text).toBe('Settings');
    expect(String(kit.filter((n) => n.reference === 'ui:table').at(-1)!.settings!.text)).toContain('`level`');

    const homeShell = pages[0].layout;
    expect(homeShell.reference).toBe('docs:docsShell');
    expect(homeShell.settings?.layoutMode).toBe('home');
    const home = flat(homeShell);
    expect(home.some((n) => n.reference === 'docs:homeHero')).toBe(true);
    const pkgGrid = home.find((n) => n.reference === 'docs:cardGrid' && n.settings?.heading === 'Packages & Tile Palettes')!;
    expect(JSON.parse(String(pkgGrid.settings?.itemsJson)).map((c: { href: string }) => c.href)).toEqual(['/core', '/react', '/ui-kit-react']);
    expect(home.some((n) => n.settings?.text === 'Generated from `abc`.')).toBe(true);
  });

  it('refuses a page where two parts would land on one anchor', () => {
    const { index } = fixture();
    const one = docModuleOf([{ file: 'a.ts', text: '/**\n * @doc A\n */\n' }], { owner: '@mosetta/x', slug: 'a' })!;
    const two = docModuleOf([{ file: 'tiles/a/a.component.tsx', text: '/**\n * @doc A\n */\n' }], { owner: '@mosetta/x', slug: 'a', kind: 'tile' })!;
    const documented = [{ name: '@mosetta/x', description: '', palette: {}, owners: ['@mosetta/x'], modules: [one, two] }];
    expect(() => docsSitePages({ documented, index, refs })).toThrow('@mosetta/x: two parts of its page land on #a');
  });

  it('lays out the conceptual guides with diagrams, tabs, steps, code examples and live previews', () => {
    const { documented, index } = fixture();
    const guides = gatherGuides();
    expect(guides.map((g) => g.slug)).toEqual([
      'why-mosetta',
      'how-it-works',
      'quick-start',
      'frontend-architecture',
      'server-pipeline',
      'data-and-storage',
      'telemetry-and-mql',
      'compare',
      'self-hosting-and-platform',
      'testing-tiles',
      'preflight-upgrades-and-sync',
      'packages-and-protocol',
    ]);
    expect(guideRouteOf(guides[0])).toBe('/why-mosetta');
    expect(guidePageNameOf(guides[0])).toBe('whyMosetta');

    const pages = docsSitePages({
      documented,
      index,
      refs,
      guides,
      imageUrlOf: (p) => `https://cdn.example.dev/${p}`,
    });

    const howNodes = flat(pages.find((p) => p.route === '/how-it-works')!.layout);
    expect(howNodes.some((n) => n.reference === 'docs:diagram' && n.settings?.src === 'https://cdn.example.dev/packages/core/docs-assets/architecture-overview.jpg')).toBe(true);
    expect(howNodes.some((n) => n.reference === 'docs:liveExample' && n.settings?.tileAddress === '@mosetta/docs/demoCounter')).toBe(true);

    const quickNodes = flat(pages.find((p) => p.route === '/quick-start')!.layout);
    expect(quickNodes.some((n) => n.reference === 'docs:steps')).toBe(true);
    expect(quickNodes.some((n) => n.reference === 'docs:tabs')).toBe(true);

    const frontendNodes = flat(pages.find((p) => p.route === '/frontend-architecture')!.layout);
    expect(frontendNodes.filter((n) => n.reference === 'docs:diagram')).toHaveLength(2);
    expect(frontendNodes.some((n) => n.reference === 'docs:cardGrid')).toBe(true);

    const serverNodes = flat(pages.find((p) => p.route === '/server-pipeline')!.layout);
    expect(serverNodes.some((n) => n.reference === 'docs:diagram' && String(n.settings?.src).endsWith('server-pipeline-serverless.jpg'))).toBe(true);

    const telemetryNodes = flat(pages.find((p) => p.route === '/telemetry-and-mql')!.layout);
    expect(telemetryNodes.some((node) => JSON.stringify(node.settings).includes('compare prev'))).toBe(true);

    const dataNodes = flat(pages.find((p) => p.route === '/data-and-storage')!.layout);
    expect(dataNodes.some((n) => n.reference === 'docs:diagram' && String(n.settings?.src).endsWith('data-content-storage.jpg'))).toBe(true);
    expect(dataNodes.some((n) => n.reference === 'docs:steps')).toBe(true);
    expect(dataNodes.some((n) => n.reference === 'docs:tabs')).toBe(true);

    const collected = collectDiagramAssets({ documented, guides });
    expect(collected).toContain('apps/docs/assets/hero-mosaic.jpg');
    expect(collected).toContain('packages/core/docs-assets/architecture-overview.jpg');
    expect(collected).toContain('packages/react/docs-assets/frontend-render-tree.jpg');
    expect(collected).toContain('packages/router/docs-assets/tile-palette-router.jpg');
    expect(collected).toContain('packages/server/docs-assets/server-pipeline-serverless.jpg');
    expect(collected).toContain('packages/content/docs-assets/data-content-storage.jpg');
  });

  it('keeps the Preflight upgrade examples, MCP entry, and media sync anchor distinct', () => {
    const { documented, index } = fixture();
    const guides = gatherGuides().filter((guide) => guide.slug === 'preflight-upgrades-and-sync');
    const pages = docsSitePages({ documented, index, refs, guides });
    const layout = pages.find((page) => page.route === '/preflight-upgrades-and-sync')!.layout;
    const nodes = flat(layout);
    expect(nodes.filter((node) => node.reference === 'docs:code').map((node) => node.settings?.code)).toEqual([
      expect.stringContaining('export const migrations'),
      expect.stringMatching(/^# Preview upgrade impact[\s\S]+mosetta upgrade rollback --site my-site --batch <batchId>$/),
      expect.stringMatching(/^# Preview pages[\s\S]+mosetta content pull --site my-site$/),
    ]);
    expect(nodes.some((node) => node.reference === 'ui:item' && String(node.settings?.text).startsWith('**MCP:**'))).toBe(true);

    const expectedAnchors = [
      'traffic-light-classification',
      'safe-batch-rollback',
      '4-bidirectional-media-sync-mosetta-content-push-pull',
    ];
    const toc: { anchor: string }[] = JSON.parse(String(layout.settings?.tocJson));
    expect(toc.slice(-3).map((entry) => entry.anchor)).toEqual(expectedAnchors);
    expect(nodes.filter((node) => node.reference === 'docs:anchorHeading').slice(-3).map((node) => node.settings?.anchor)).toEqual(expectedAnchors);
  });

  it('embeds liveExample, callout, and diagram nodes generated straight from @doc comments', () => {
    const withDirectives = docModuleOf([{
      file: 'tiles/button/button.component.tsx',
      text: [
        '/**',
        ' * @doc Button',
        ' * A button.',
        ' * ![Button diagram](../../docs-assets/button.jpg "Button Anatomy")',
        ' * @preview @mosetta/ui-kit-react/button | Live Button | {"text":"Go","variant":"default"}',
        ' * @callout tip | Theme | Uses theme tokens.',
        ' */',
      ].join('\n'),
    }], { owner: '@mosetta/ui-kit-react', slug: 'button', kind: 'tile' })!;
    const index = new DocIndex();
    index.add(withDirectives);
    const documented = [{ name: '@mosetta/ui-kit-react', description: 'Kit', palette: {}, owners: ['@mosetta/ui-kit-react'], modules: [withDirectives] }];
    const pages = docsSitePages({ documented, index, refs, imageUrlOf: (p) => `https://cdn.example.dev/${p}` });
    const nodes = flat(pages[1].layout);
    const live = nodes.find((n) => n.reference === 'docs:liveExample')!;
    expect(live.settings).toMatchObject({ title: 'Live Button', tileAddress: '@mosetta/ui-kit-react/button', targetReference: 'ui:button' });
    expect(live.children[0]).toMatchObject({ reference: 'ui:button', settings: { text: 'Go', variant: 'default' } });
    expect(nodes.find((n) => n.reference === 'docs:callout')!.settings).toEqual({ tone: 'tip', title: 'Theme', text: 'Uses theme tokens.' });
    expect(nodes.find((n) => n.reference === 'docs:diagram')!.settings).toMatchObject({
      src: 'https://cdn.example.dev/packages/ui-kit-react/docs-assets/button.jpg',
      title: 'Button Anatomy',
      caption: 'Button diagram',
    });
  });

  it('resolves diagram paths, highlights code tokens, ranks ⌘K search, and updates live preview props', () => {
    expect(resolveDiagramAsset('../../docs-assets/arch.jpg', 'packages/core/src/models/tileHosts.ts')).toEqual({
      kind: 'repo',
      repoPath: 'packages/core/docs-assets/arch.jpg',
    });
    expect(resolveDiagramAsset('https://cdn.mosetta.dev/x.jpg', 'apps/docs/guides/a.md')).toEqual({
      kind: 'url',
      url: 'https://cdn.mosetta.dev/x.jpg',
    });

    const tokens = SyntaxHighlighter.tokenize('const x = "hi"; // note', 'ts');
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"hi"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'comment' && t.text === '// note')).toBe(true);

    const ranked = DocsShellCodec.search([
      { title: 'Quick Start', href: '/quick-start', group: 'Getting Started', snippet: 'Launch in 5 min' },
      { title: 'Server Pipeline', href: '/server-pipeline', group: 'Architecture', snippet: 'portable V8 isolates' },
    ], 'isolates');
    expect(ranked.map((r) => r.href)).toEqual(['/server-pipeline']);

    const parsed = LiveExamplePropsCodec.parseProps('{"headline":"Hi","count":2,"compact":false}');
    expect(parsed.error).toBeNull();
    const updated = LiveExamplePropsCodec.updateField(parsed.props, 'compact', true);
    expect(updated.compact).toBe(true);
    expect(LiveExamplePropsCodec.parseProps('[]').error).toBe('Props must be a JSON object.');
  });
});
