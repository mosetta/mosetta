// Static publish / SSG. Builds the deployable distributive and asserts the layout:
// concrete-route pages → flat <name>.html, pages.json (array, for SPA router), system.js as a file,
// artifacts present, pages/ collection NOT shipped, and devOnly page + prefab excluded.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { readThreeTierCatalogFromDir } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('static publish (stage 4, SSG)', () => {
  let outDir = '';

  function exists(rel) {
    return fs.existsSync(path.join(outDir, rel));
  }

  function read(rel) {
    return fs.readFileSync(path.join(outDir, rel), 'utf8');
  }

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-'));
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('splits the dist: client artifacts under public/', () => {
    // dist split into public/ + private/: client-facing stuff lives under public/,
    // nothing leaks to the dist root (would risk deploying server artifacts to the CDN).
    expect(exists('public'), 'public/ folder emitted').toBeTruthy();
    expect(exists('@fixture'), 'no client artifacts at the dist root — they live under public/').toBe(false);
  });

  it('emits a concrete page as flat public/home.html (relative refs, new-style boot, no livereload)', () => {
    expect(exists('public/home.html'), 'home.html emitted flat in public/').toBeTruthy();
    const home = read('public/home.html');
    expect(home.includes('id="pageContent"'), 'shell embeds page tree').toBeTruthy();
    expect(home.includes('@fixture/renderapp@0.0.1/main'), 'app ref in tree').toBeTruthy();
    expect(/src="https?:\/\//.test(home), 'static shell uses RELATIVE script srcs (portable)').toBe(false);
    // new-style boot: loader from the root script facet folder + systemjs-module entries,
    // #pageContent BEFORE the loader, no root-level system.js/bootstrap.js in the HTML
    const HOME_SCRIPT = '@fixture/renderapp@0.0.1/main/script';
    const homeLoader = `${entityDirOf(HOME_SCRIPT)}/loader.js`;
    const homeScript = artifactKeyOf(HOME_SCRIPT, 'js');
    expect(home.includes(`src="${homeLoader}?v=`), 'loader referenced from the script facet folder (relative, content-addressed)').toBeTruthy();
    expect(home.includes(`type="mosetta-module" src="${homeScript}?v=`), 'script facet entry emitted, content-addressed').toBeTruthy();
    expect(home.indexOf('id="pageContent"') < home.indexOf(homeLoader), '#pageContent precedes the loader').toBeTruthy();
    expect(/src="(?:https?:\/\/[^"]+\/)?bootstrap\.js/.test(home), 'no legacy bootstrap in a new-style static shell').toBe(false);
    expect(home.includes('EventSource'), 'no livereload in static HTML').toBe(false);
    // declared browser closure: preload hints down to transitive deps + tree css
    expect(home.includes(`<link rel="preload" as="script" href="${homeScript}?v=`),
      'entry artifact preloaded (relative, content-addressed)').toBeTruthy();
    // the preload and the entry that uses it are ONE address — a mismatch would fetch twice and
    // leave the preload's integrity unchecked
    const escapedHomeScript = homeScript.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const preloaded = new RegExp(`href="(${escapedHomeScript}\\?v=[^"]+)"`).exec(home)?.[1];
    expect(preloaded && home.includes(`type="mosetta-module" src="${preloaded}"`), 'the entry script uses the preloaded address').toBeTruthy();
    expect(/<link rel="preload" as="script" href="deps\/react-dom@[^"]+\/client\.js[^"]*" integrity="sha256-[^"]+" crossorigin="anonymous">/.test(home),
      'transitive dependency (react-dom/client via runtime/react) preloaded').toBeTruthy();
    const HELLO_CMP = '@fixture/renderapp@0.0.1/hello/component';
    const helloCss = artifactKeyOf(HELLO_CMP, 'css').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(new RegExp(`<link rel="stylesheet" href="${helloCss}(\\?v=[^"]+)?" crossorigin="anonymous">`).test(home),
      'styled tree module declared as a stylesheet in the SSG shell').toBeTruthy();
    // the landing page has no action-calling modules → ZERO server-action artifacts in
    // its declared closure (the slice self-wires from useServerAction and ships only with users)
    expect(home.includes('server-action'), 'no server-action artifacts in a page without action modules').toBe(false);
  });

  it('writes pages.json as an array of non-devOnly pages (SPA router)', () => {
    const pages = JSON.parse(read('public/pages.json'));
    expect(Array.isArray(pages), 'pages.json is an array').toBe(true);
    expect(pages.some((p) => p.pattern === '/'), 'pages.json has the home route').toBeTruthy();
    expect(pages.some((p) => p.pattern === '/draft'), 'pages.json EXCLUDES the devOnly page').toBe(false);
  });

  it('ships module artifacts; root-level runtime files gone', () => {
    // artifacts present under public/; the ROOT-LEVEL runtime files are gone — the loader
    // ships co-located with script facets, checked in the script-facets phase
    expect(!exists('public/loader.js') && !exists('public/system.js') && !exists('public/bootstrap.js'),
      'no root-level loader.js/system.js/bootstrap.js in the dist').toBe(true);
    expect(exists(`public/${artifactKeyOf('@fixture/renderapp@0.0.1/main/component')}`), 'module artifact shipped').toBeTruthy();
  });

  it('builds script facets: named-register artifacts, catalog entities, co-located loader, seeded closure, re-keyed ssr grain', () => {
    // script facets: built as ORDINARY modules (named register), present as entities
    // in the unified modules.json catalog (scripts.json is dead), the loader
    // (systemjs + named-register + resolver prolog) co-located into each script facet's folder,
    // the dependency closure seeded by the facet's static imports (runtime/react →
    // react-dom/client), and the default ssr grain re-keyed off the script facet.
    const SCRIPT_MAIN = '@fixture/renderapp@0.0.1/main/script';
    const SCRIPT_HELLO = '@fixture/renderapp@0.0.1/hello/script';
    const catalogIds = new Set(readThreeTierCatalogFromDir(path.join(outDir, 'public')).map((e) => e.id));
    expect(catalogIds.has(SCRIPT_MAIN) && catalogIds.has(SCRIPT_HELLO), 'script facets are catalog entities').toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'scripts.json')), 'scripts.json is dead (superseded by the unified modules.json catalog)').toBe(false);
    expect(new RegExp(`__mosetta__\\|\\|\\{\\}\\)\\[["']${SCRIPT_MAIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']\\]=\\[function`).test(read(`public/${artifactKeyOf(SCRIPT_MAIN)}`)),
      'script facet artifact is a passive factory registration module').toBeTruthy();
    for (const s of [SCRIPT_MAIN, SCRIPT_HELLO]) {
      const loader = read(`public/${entityDirOf(s)}/loader.js`);
      expect(loader.includes('mosetta-module'), 'co-located loader discovers mosetta-module entries').toBeTruthy();
      expect(loader.includes('pageContent'), 'co-located loader carries the resolver prolog (reads #pageContent)').toBeTruthy();
    }
    const mosettaDeps = fs.readdirSync(path.join(outDir, 'public', 'deps', '@mosetta'));
    const workspaceReactVersion = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'react', 'package.json'), 'utf8')).version;
    const reactPkg = mosettaDeps.find((d) => d === `react@${workspaceReactVersion}`);
    expect(reactPkg, '@mosetta/react dependency artifact shipped').toBeTruthy();
    expect(exists(`public/deps/@mosetta/${reactPkg}/start.js`), '@mosetta/react/start shipped as a dependency artifact').toBeTruthy();
    expect(exists(`public/deps/@mosetta/${reactPkg}/${reactPkg}.js`), 'the react binding is ONE root artifact (the singleton entry)').toBeTruthy();
    expect(exists(`public/deps/@mosetta/${reactPkg}/context.js`) || exists(`public/deps/@mosetta/${reactPkg}/hooks.js`),
      'the merged subpaths no longer ship as artifacts of their own').toBe(false);
    const reactDomPkg = fs.readdirSync(path.join(outDir, 'public', 'deps')).find((d) => d.startsWith('react-dom@'));
    expect(reactDomPkg && exists(`public/deps/${reactDomPkg}/client.js`), 'react-dom/client in the closure (seeded via the script facet)').toBeTruthy();
    expect(read(`public/deps/${reactDomPkg}/client.js`).split('\n').length < 50,
      'production client artifacts are MINIFIED (dev react-dom is thousands of lines)').toBe(true);
    expect(exists(`private/${artifactKeyOf('@fixture/renderapp@0.0.1/hello/ssr')}`),
      'default ssr grain generated for the component+script module (re-keyed off the script facet)').toBeTruthy();
  });

  it('excludes pages/ collection, devOnly page and prefab; ships the normal prefab', () => {
    expect(exists('public/pages'), 'per-file pages/ collection NOT shipped').toBe(false);
    expect(exists('public/draft.html'), 'devOnly page has no HTML').toBe(false);
    expect(exists('public/prefabs/@fixture/renderapp/card.json'), 'non-devOnly prefab shipped as JSON under its author').toBeTruthy();
    expect(exists('public/prefabs/@fixture/renderapp/sandbox.json'), 'devOnly prefab excluded').toBe(false);
  });
});
