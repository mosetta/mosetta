// The page as a reader gets it: the files its HTML fetches, the modules they belong to,
// what each module asked for against what the page loads, the sums and the page's rules.
import { describe, expect, it } from 'vitest';
import { depCdnPath } from '@mosetta/core/naming';
import {
  BUILT_IN_RULES,
  ServedPageAnalyzer,
  ServedPageParser,
  ServedPageRules,
} from '../../../node_modules/@mosetta/editor/tiles/pageModules/servedPage';
import type { ICatalogItem, IFileSize, IOrder } from '../../../node_modules/@mosetta/editor/tiles/pageModules/servedPage';
import { DEFAULT_SHARED } from '../../server/src/versionAlignment';

const CDN = 'https://cdn.example/platform';
const at = (id: string, file?: string) => {
  if (file) return `${CDN}/${file}?v=abc`;
  if (id.startsWith('deps/')) return `${CDN}/${depCdnPath(id)}?v=abc`;
  const parts = id.split('/');
  const facet = parts.pop()!;
  const tileBase = parts[parts.length - 1];
  return `${CDN}/${parts.join('/')}/${tileBase}.${facet}.js?v=abc`;
};
const HEADING = 'kit@0.0.1/heading/component';
const REACT_1 = 'deps/@mosetta/react@0.0.1';
const REACT_2 = 'deps/@mosetta/react@0.0.2';
const UI = 'deps/@mosetta/ui@0.0.1';
const DI_3 = 'deps/@mosetta/di@0.0.3';
const DI_2 = 'deps/@mosetta/di@0.0.2';
const ROOT_SCRIPT = 'tool@0.0.3/page/component';

const html = `<!doctype html><html><head>
<link rel="preload" as="script" href="${at(HEADING)}" integrity="sha256-x" crossorigin="anonymous">
<link rel="preload" as="script" href="${at(REACT_2)}">
<link rel="preload" as="script" href="${at(UI)}">
<link rel="preload" as="script" href="${at(DI_2)}">
<link rel="stylesheet" href="${at(HEADING, 'kit@0.0.1/heading/heading.styles.css')}">
<link rel="icon" href="/favicon.ico">
</head><body>
<img src="/media/cover.webp" loading="lazy" alt="">
<img src="data:image/png;base64,AAAA" alt="">
<script id="pageContent" type="application/json">{"id":"home","settings":{"versions":{"shared":{"react":{"singleton":true}}}}}</script>
<script src="${CDN}/tool@0.0.3/page/loader.js?v=1"></script>
<script type="mosetta-module" src="${at(HEADING)}"></script>
</body></html>`;

const catalog = new Map<string, ICatalogItem>([
  [HEADING, { id: HEADING, reference: { type: 'component', namespace: 'kit', name: 'heading', version: '0.0.1' }, dependencies: [REACT_1, UI, DI_3] }],
  [REACT_2, { id: REACT_2, reference: { type: 'package', specifier: '@mosetta/react', version: '0.0.2' }, dependencies: [DI_2] }],
  [REACT_1, { id: REACT_1, reference: { type: 'package', specifier: '@mosetta/react', version: '0.0.1' } }],
  [UI, { id: UI, reference: { type: 'package', specifier: '@mosetta/ui', version: '0.0.1' }, dependencies: [REACT_1] }],
  [DI_2, { id: DI_2, reference: { type: 'package', specifier: '@mosetta/di', version: '0.0.2' } }],
  [DI_3, { id: DI_3, reference: { type: 'package', specifier: '@mosetta/di', version: '0.0.3' } }],
]);

describe('the served page', () => {
  it('fetches each file once: preloads, styles, scripts, images — not a data URI, not the favicon', () => {
    const { files, doc } = ServedPageParser.readServedPage(html, 'https://site.example/');
    expect(files.map((f) => [f.kind, f.moduleId, f.lazy ?? false])).toEqual([
      ['js', HEADING, false],
      ['js', REACT_2, false],
      ['js', UI, false],
      ['js', DI_2, false],
      ['css', HEADING, false],
      ['js', ROOT_SCRIPT, false],
      ['image', null, true],
    ]);
    expect(files[6].url).toBe('https://site.example/media/cover.webp');
    expect(ServedPageRules.pageRulesOf(doc?.settings as Record<string, unknown>)).toEqual({ react: { singleton: true } });
  });

  it('preserves nested tile segments ending in a facet name for <tileBase>.styles.css and loader.js', () => {
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/card/styles/styles.styles.css')))
      .toBe('@acme/ui@1.0.0/card/styles/component');
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/card/styles/loader.js')))
      .toBe('@acme/ui@1.0.0/card/styles/component');
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/card/styles/styles.component.js')))
      .toBe('@acme/ui@1.0.0/card/styles/component');
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/card/styles/styles.editor.css')))
      .toBe('@acme/ui@1.0.0/card/styles/editor');
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/styles/styles.styles.css')))
      .toBe('@acme/ui@1.0.0/styles/component');
    expect(ServedPageParser.moduleIdOf(new URL('https://code.test/@acme/ui@1.0.0/card/styles/styles.css')))
      .toBeNull();
  });

  it('preserves raw percent-encoded prefix roots, scans every /deps/ boundary, and rejects %2F/%5C smuggling', () => {
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/my%20site/@acme/kit@1.0.0/card/card.component.js')))
      .toEqual({ root: 'https://cdn.test/my%20site/', moduleId: '@acme/kit@1.0.0/card/component' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/my%20site/%40acme/kit@1.0.0/card/loader.js')))
      .toEqual({ root: 'https://cdn.test/my%20site/', moduleId: '@acme/kit@1.0.0/card/component' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/mirror/deps/react@19.2.0/react@19.2.0.js')))
      .toEqual({ root: 'https://cdn.test/deps/mirror/', moduleId: 'deps/react@19.2.0' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js')))
      .toEqual({ root: 'https://cdn.test/', moduleId: 'deps/@mosetta/runtime@0.0.44' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/react@19.2.0/index.js')))
      .toEqual({ root: 'https://cdn.test/', moduleId: 'deps/react@19.2.0/index' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/@mosetta/editor@0.1.2/embedded.css')))
      .toEqual({ root: 'https://cdn.test/', moduleId: 'deps/@mosetta/editor@0.1.2/embedded.css' });
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/@mosetta/ui@1.0.0/fonts/inter.woff2')))
      .toBeNull();
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/deps/mirror/@acme/kit@1.0.0/card/card.component.js')))
      .toEqual({ root: 'https://cdn.test/deps/mirror/', moduleId: '@acme/kit@1.0.0/card/component' });

    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/tenant%2Fone/@acme/kit@1.0.0/card/card.component.js'))).toBeNull();
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/p/deps/foo@1.0.0/a%2Fb.js'))).toBeNull();
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/p/%40acme%2Fkit@1.0.0/card/card.component.js'))).toBeNull();
    expect(ServedPageParser.moduleRootAndId(new URL('https://cdn.test/p/deps/foo@1.0.0/a%5Cb.js'))).toBeNull();
  });

  it('a stylesheet\'s fonts and images, each once, relative to the stylesheet', () => {
    const css = '@font-face{src:url("../fonts/inter.woff2") format("woff2"),url(../fonts/inter.woff2)} .a{background:url(\'hero.png\')} .b{mask:url(data:image/svg+xml,x)}';
    expect(ServedPageParser.readStylesheet(css, `${CDN}/x/x.css`).map((f) => [f.kind, f.url])).toEqual([
      ['font', `${CDN}/fonts/inter.woff2`],
      ['image', `${CDN}/x/hero.png`],
    ]);
  });
});

describe('the fonts the text uses', () => {
  const css = [
    '@font-face{font-family:\'Inter\';font-style:normal;font-weight:400;src:url(latin.woff2) format("woff2"),url(latin.woff) format("woff");unicode-range:U+0000-00FF, U+0131}',
    '@font-face{font-family:\'Inter\';font-style:normal;font-weight:400;src:url(cyrillic.woff2) format("woff2");unicode-range:U+0400-045F}',
    '@font-face{font-family:"Inter";font-weight:bold;src:url(bold.woff2)}',
    '.x{background:url(i.png)}',
  ].join('\n');
  const at = `${CDN}/t/t.css`;
  const files = ServedPageParser.readStylesheet(css, at);
  const faces = ServedPageParser.readFontFaces(css, at);
  const nameOf = (url: string) => url.split('/').pop();

  it('a stylesheet\'s faces: family, weight, style, the range made canonical, its files in order', () => {
    expect(faces.map((f) => [f.family, f.weight, f.style, f.unicodeRange, f.urls.map(nameOf)])).toEqual([
      ['\'Inter\'', '400', 'normal', '0-ff,131', ['latin.woff2', 'latin.woff']],
      ['\'Inter\'', '400', 'normal', '400-45f', ['cyrillic.woff2']],
      ['"Inter"', 'bold', 'normal', '0-10ffff', ['bold.woff2']],
    ]);
  });

  it('a face the preview loaded counts by its first file; other formats and faces never fetched', () => {
    const loaded = [{ family: 'Inter', weight: '400', style: 'normal', unicodeRange: 'U+0-FF, U+131' }];
    expect(ServedPageParser.markUnusedFonts(files, faces, loaded).map((f) => [f.url.split('/').pop(), f.unused ?? false])).toEqual([
      ['latin.woff2', false], ['latin.woff', true], ['cyrillic.woff2', true], ['bold.woff2', true], ['i.png', false],
    ]);
    expect(ServedPageParser.markUnusedFonts(files, faces, [{ family: 'Inter', weight: '700', style: 'normal', unicodeRange: 'U+0-10FFFF' }])
      .filter((f) => !f.unused && f.kind === 'font').map((f) => f.url.split('/').pop()), 'bold is 700').toEqual(['bold.woff2']);
  });

  it('with no word from the preview each face counts once — at most', () => {
    expect(ServedPageParser.markUnusedFonts(files, faces, []).filter((f) => !f.unused && f.kind === 'font').map((f) => f.url.split('/').pop()))
      .toEqual(['latin.woff2', 'cyrillic.woff2', 'bold.woff2']);
  });
});

describe('the page\'s modules, by package', () => {
  const { files } = ServedPageParser.readServedPage(html, 'https://site.example/');
  const modules = ServedPageAnalyzer.pageModules(files, catalog);
  const titles = (rows: readonly { title: string }[]) => rows.map((m) => m.title);

  it('a distribution\'s blocks and a package\'s entries, distributions first; the loader and media are no module\'s', () => {
    expect(modules.groups.map((g) => [g.key, g.kind, titles(g.modules)])).toEqual([
      ['kit@0.0.1', 'distribution', ['heading']],
      ['@mosetta/react@0.0.2', 'package', ['@mosetta/react']],
      ['@mosetta/ui@0.0.1', 'package', ['@mosetta/ui']],
      ['@mosetta/di@0.0.2', 'package', ['@mosetta/di']],
    ]);
    expect(modules.groups[0].modules[0].files.map((f) => f.kind), 'the block\'s script and its style').toEqual(['js', 'css']);
    expect(modules.assets.map((a) => a.kind), 'the loader, then the cover').toEqual(['js', 'image']);
  });

  it('an asked version taken over by another is crossed, an older one than asked is a warning; each edge leads to what loads', () => {
    expect(modules.byId.get(HEADING)?.dependencies.map((d) => [d.label, d.asked, d.given, d.crossed, d.lower, d.loadedId])).toEqual([
      ['@mosetta/react', '0.0.1', '0.0.2', true, false, REACT_2],
      ['@mosetta/ui', '0.0.1', '0.0.1', false, false, UI],
      ['@mosetta/di', '0.0.3', '0.0.2', true, true, DI_2],
    ]);
    expect(modules.byId.get(REACT_2)?.dependencies.map((d) => d.loadedId), 'a package\'s own edges open the same way').toEqual([DI_2]);
  });

  it('an entry belongs to its package', () => {
    expect(['@mosetta/ui/css/base.css', 'react/jsx-runtime', 'react-dom', '@scope/x'].map(ServedPageAnalyzer.packageNameOf)).toEqual(['@mosetta/ui', 'react', 'react-dom', '@scope/x']);
  });
});

describe('the sums', () => {
  const { files } = ServedPageParser.readServedPage(html, 'https://site.example/');
  const sizes = new Map<string, IFileSize>(files.map((f, i) => [f.url, { bytes: 1000 * (i + 1), gzip: 100 * (i + 1) }]));

  it('text counts gzipped, an image as it is; an unmeasured file leaves the gzip open', () => {
    expect(ServedPageAnalyzer.weightOf(files, sizes)).toEqual({ count: 7, bytes: 28000, gzip: 100 + 200 + 300 + 400 + 500 + 600 + 7000 });
    const partial = new Map(sizes);
    partial.set(files[0].url, { bytes: 1000, gzip: null });
    expect(ServedPageAnalyzer.weightOf(files, partial).gzip).toBeNull();
  });

  it('bytes as people read them', () => {
    expect([
      ServedPageAnalyzer.formatBytes(650),
      ServedPageAnalyzer.formatBytes(4300),
      ServedPageAnalyzer.formatBytes(342812),
      ServedPageAnalyzer.formatBytes(5 * 1024 * 1024),
    ]).toEqual(['650 B', '4.2 KB', '335 KB', '5.0 MB']);
  });
});

describe('the order and the bars', () => {
  const rows = [
    { name: 'react-dom', weight: { count: 2, bytes: 177000, gzip: 56000 } },
    { name: '@mosetta/ui', weight: { count: 4, bytes: 23900, gzip: 8600 } },
    { name: 'Theme', weight: { count: 1, bytes: 7600, gzip: 9000 } },
    { name: 'outlet', weight: { count: 1, bytes: 967, gzip: null } },
  ];
  const names = (order: IOrder | null) => ServedPageRules.ordered({
    rows,
    order,
    nameOf: (r) => r.name,
    weightOf: (r) => r.weight,
  }).map((r) => r.name);

  it('a column orders its own way first, a second click the other way', () => {
    expect(ServedPageRules.nextOrder(null, 'size')).toEqual({ by: 'size', descending: true });
    expect(ServedPageRules.nextOrder(null, 'name')).toEqual({ by: 'name', descending: false });
    expect(ServedPageRules.nextOrder({ by: 'size', descending: true }, 'size')).toEqual({ by: 'size', descending: false });
    expect(ServedPageRules.nextOrder({ by: 'size', descending: false }, 'name')).toEqual({ by: 'name', descending: false });
  });

  it('by name regardless of case and scope sign, by size, by gzip (bytes where none); no order keeps the page\'s', () => {
    expect(names(null)).toEqual(['react-dom', '@mosetta/ui', 'Theme', 'outlet']);
    expect(names({ by: 'name', descending: false })).toEqual(['@mosetta/ui', 'outlet', 'react-dom', 'Theme']);
    expect(names({ by: 'size', descending: true })).toEqual(['react-dom', '@mosetta/ui', 'Theme', 'outlet']);
    expect(names({ by: 'size', descending: false })).toEqual(['outlet', 'Theme', '@mosetta/ui', 'react-dom']);
    expect(names({ by: 'gzip', descending: true })).toEqual(['react-dom', 'Theme', '@mosetta/ui', 'outlet']);
  });

  it('the tool\'s state in the address: the order and the open rows, read back as written', () => {
    const state = ServedPageRules.writeToolState({ by: 'size', descending: true }, new Set(['packages', '@mosetta/ui-kit-react@0.0.1/theme', '@mosetta/ui-kit-react@0.0.1']));
    expect(state).toBe('order:size-down,@mosetta/ui-kit-react@0.0.1,@mosetta/ui-kit-react@0.0.1/theme,packages');
    expect(ServedPageRules.readToolState(state)).toEqual({ order: { by: 'size', descending: true }, opened: new Set(['packages', '@mosetta/ui-kit-react@0.0.1', '@mosetta/ui-kit-react@0.0.1/theme']) });
    expect(ServedPageRules.writeToolState(null, []), 'nothing to say').toBeNull();
    expect(ServedPageRules.readToolState(null)).toEqual({ order: null, opened: new Set() });
    expect(ServedPageRules.readToolState('order:weird-down,rules').order, 'an order it does not know is none').toBeNull();
  });

  it('the bar goes from green to red as the share grows, red from a third of the page', () => {
    expect([
      ServedPageRules.shareHue(0),
      ServedPageRules.shareHue(0.165),
      ServedPageRules.shareHue(0.33),
      ServedPageRules.shareHue(0.9),
      ServedPageRules.shareHue(-1),
    ]).toEqual([120, 60, 0, 0, 120]);
  });
});

describe('the rules', () => {
  it('the built-in rule is the server\'s', () => {
    expect(BUILT_IN_RULES).toEqual(DEFAULT_SHARED);
  });

  it('read, set and removed in the root\'s settings, the rest of them kept', () => {
    const settings = { title: 'Home', versions: { shared: { react: { singleton: true } }, other: 1 } };
    const set = ServedPageRules.withRule(settings, '@mosetta/di', { singleton: true, version: '0.0.2' });
    expect(set).toEqual({ versions: { shared: { react: { singleton: true }, '@mosetta/di': { singleton: true, version: '0.0.2' } }, other: 1 } });
    expect(ServedPageRules.withRule({ ...settings, ...set }, 'react', null)).toEqual({ versions: { shared: { '@mosetta/di': { singleton: true, version: '0.0.2' } }, other: 1 } });
    expect(ServedPageRules.withRule(undefined, 'react', { singleton: true })).toEqual({ versions: { shared: { react: { singleton: true } } } });
  });

  it('said in words; a package\'s versions the newest first', () => {
    expect(ServedPageRules.describeRule({ singleton: true, version: 'highest' })).toBe('one copy, the newest any block asks for');
    expect(ServedPageRules.describeRule({ singleton: true, version: '0.0.2' })).toBe('one copy, exactly 0.0.2');
    expect(ServedPageRules.describeRule({ singleton: true })).toBe('one copy');
    expect(ServedPageRules.versionsOf(catalog.values(), '@mosetta/di')).toEqual(['0.0.3', '0.0.2']);
  });
});
