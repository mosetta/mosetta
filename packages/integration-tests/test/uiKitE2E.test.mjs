// The mosetta-ui DISTRIBUTIVE builds and renders end-to-end.
//   build:  renderapp fixture + @mosetta/ui-kit library root → 16 component + 16 editor modules
//           in modules.json (the catalog's hasEditor pairing base), scoped css artifacts with
//           the dui theme inside;
//   render: the /ui page (a tree of ui nodes with node.settings) renders headless — settings
//           reach the markup, variant axes switch classes, named card slots fill, css delivered
//           via the bare '@mosetta/ui/ui.css' import lands scoped per module.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { tileScopeClass } from '@mosetta/react/internal';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { createFileModuleLoader } from './harness/fileLoader.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_VERSION } from './harness/editorVersion.mjs';
import { readThreeTierCatalogFromDir } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

function UI(type, name) {
  return `@mosetta/ui-kit-react@${KIT_VERSION}/${name}/${type}`;
}
const NAMES = ['stack', 'heading', 'text', 'button', 'card', 'image', 'video', 'theme', 'link', 'section', 'columns', 'dock', 'list', 'item', 'quote', 'outlet'];

describe('@mosetta/ui-kit-react distributive e2e', () => {
  let distro = '';
  let modulesIndex = null;
  let catalogById = null;
  let dom = null;

  function cssDeps(id) {
    return (catalogById[id]?.dependencies ?? []).filter((d) => d.startsWith('deps/') && d.endsWith('.css')).map((d) => artifactKeyOf(d, 'css'));
  }

  beforeAll(async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-')); // own dist: tests run CONCURRENTLY
    distro = path.join(outDir, 'public');
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    modulesIndex = readThreeTierCatalogFromDir(distro);
    catalogById = Object.fromEntries(modulesIndex.map((e) => [e.id, e]));
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    dom?.window.close();
  });

  it('builds 16 component + 16 editor @mosetta/ui-kit-react modules into modules.json', () => {
    // modules.json: component + editor facets for every ui module (the hasEditor pairing base)
    const fulls = new Set(modulesIndex.map((m) => m.id));
    for (const n of NAMES) {
      expect(fulls.has(UI('component', n)), `${n}.component built`).toBeTruthy();
      expect(fulls.has(UI('editor', n)), `${n}.editor built (hasEditor pairing positive case)`).toBeTruthy();
    }
  });

  it('ships granular shared css slices (one base for the kit), plain styles path intact', () => {
    // css artifacts: granular '@mosetta/ui/<slice>.css' slices ship as SHARED
    // dependency artifacts (no re-scoping); base.css is ONE for the whole ui-kit; the module's
    // authored styles stay a per-module scoped artifact as before
    const headingShared = cssDeps(UI('component', 'heading'));
    expect(headingShared?.length, `heading css → base + typography + inline slices (got: ${headingShared?.join(', ')})`).toBe(3);
    expect(headingShared.every((p) => p.startsWith('deps/')), 'slices are dependency catalog entities').toBe(true);
    const buttonShared = cssDeps(UI('component', 'button'));
    expect(buttonShared[0], 'base.css — ONE shared artifact for the whole ui-kit').toBe(headingShared[0]);
    expect(buttonShared[1], 'component slices differ (button vs typography)').not.toBe(headingShared[1]);
    const baseCss = fs.readFileSync(path.join(distro, headingShared[0]), 'utf8');
    expect(baseCss.includes('.dui-root') && baseCss.includes('--dui-primary'), 'base: theme delivered self-isolated').toBe(true);
    const typoCss = fs.readFileSync(path.join(distro, headingShared[1]), 'utf8');
    expect(typoCss.includes('dui\\:text-4xl'), 'typography slice utilities delivered').toBeTruthy();
    expect(typoCss.includes(`.${tileScopeClass(UI('component', 'heading'))} `), 'shared css is not re-scoped per module').toBe(false);
    for (const css of [baseCss, typoCss]) {
      expect(/(^|[}\n])\s*(html|body|:root|:host)[\s{,]/.test(css), 'no global selectors in shared artifacts').toBe(false);
    }
    const imageId = UI('component', 'image');
    const imageCss = fs.readFileSync(path.join(distro, artifactKeyOf(imageId, 'css')), 'utf8');
    expect(imageCss.includes(`.${tileScopeClass(imageId)} .ui-image`), 'plain module css scoped as usual').toBeTruthy();
  });

  it('covers every dui:* class in ui-kit sources with the imported slices', () => {
    // coverage invariant: every dui:* class in a ui-kit module's sources must
    // be present in the union of its shared css — the form.tsx dictionary must not lag behind
    const kitModules = path.resolve(here, '..', '..', 'ui-kit-react', 'tiles');
    for (const dir of fs.readdirSync(kitModules)) {
      const files = fs.readdirSync(path.join(kitModules, dir)).filter((f) => /\.tsx$/.test(f));
      for (const f of files) {
        const src = fs.readFileSync(path.join(kitModules, dir, f), 'utf8');
        const usedCls = [...src.matchAll(/dui:[A-Za-z0-9_./:[\]-]+/g)].map((m) => m[0]);
        if (!usedCls.length) continue;
        const facet = f.includes('.editor.') ? 'editor' : 'component';
        const union = cssDeps(UI(facet, dir))
          .map((p) => fs.readFileSync(path.join(distro, p), 'utf8')).join('\n');
        const esc = (c) => `.${c.replace(/[:./[\]]/g, (m) => `\\${m}`)}`;
        const uncovered = usedCls.filter((c) => !union.includes(esc(c)));
        expect(uncovered, `${dir}/${f}: dui classes outside the imported slices: ${uncovered.join(', ')}`).toEqual([]);
      }
    }
  });

  it('renders /ui headless: settings→markup, variant axes, named slots, placeholder', async () => {
    // headless render of the /ui page (same flow as renderHeadless)
    const pages = JSON.parse(fs.readFileSync(path.join(distro, 'pages.json'), 'utf8'));
    const page = pages.find((p) => p.pattern === '/ui');
    expect(page, '/ui page shipped in pages.json').toBeTruthy();

    dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: 'http://localhost/ui', pretendToBeVisual: true },
    );
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    const base = pathToFileURL(distro).href.replace(/\/?$/, '/');
    const moduleLoader = createFileModuleLoader({ base, config: page.settings && page.settings.versions });

    const refs = new Set();
    (function collect(node) {
      if (!node || !node.reference) return;
      refs.add(node.reference);
      for (const c of node.children || []) collect(c);
    })(page);
    if (page.fallback) refs.add(page.fallback);

    const fullRef = (ref) => {
      const parsed = parseBlueprintRef(ref);
      return parsed ? formatTileId(parsed) : ref;
    };
    const loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(fullRef(ref)))).href);
    await Promise.all([...refs].map((ref) => loader.load(ref)));
    globalThis.__mosettaModules__ = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };

    const rootEl = document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', '__mosettaModules__');
    await mountRoot({ moduleLoader, loader, distro, rootEl, page });
    await new Promise((r) => setTimeout(r, 100));

    const html = rootEl.innerHTML;
    // settings → markup
    expect(/<h1[^>]*>UI Kit demo<\/h1>/.test(html), 'heading: settings text + level=1 → h1').toBeTruthy();
    expect(html.includes('dui:text-4xl'), 'heading level variant classes').toBeTruthy();
    expect(html.includes('built from mosetta-ui') && html.includes('dui:text-muted-foreground'), 'text: tone=muted').toBe(true);
    expect(/<a[^>]*href="\/buy"[^>]*>Buy now<\/a>/.test(html), 'button: declarative anchor with href').toBeTruthy();
    expect(html.includes('dui:bg-destructive'), 'button variant=destructive classes').toBeTruthy();
    // stack direction from settings
    expect(html.includes('dui:flex-row'), 'stack: direction=horizontal → flex-row').toBeTruthy();
    // card: settings header + named slots
    expect(html.includes('Deal of the week') && html.includes('today only'), 'card header from settings').toBe(true);
    expect(html.includes('inside the card'), 'card default slot child rendered').toBeTruthy();
    expect(/<a[^>]*href="\/cart"[^>]*>Add to cart<\/a>/.test(html), 'card FOOTER slot child rendered').toBeTruthy();
    // image placeholder branch
    expect(html.includes('no image set'), 'image: empty src → placeholder').toBeTruthy();
  });
});
