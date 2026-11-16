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
import { nodeBinding } from './harness/buildBinding.mjs';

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
    expect(exists('modules'), 'no client artifacts at the dist root — they live under public/').toBe(false);
  });

  it('emits a concrete page as flat public/home.html (relative refs, new-style boot, no livereload)', () => {
    expect(exists('public/home.html'), 'home.html emitted flat in public/').toBeTruthy();
    const home = read('public/home.html');
    expect(home.includes('id="pageContent"'), 'shell embeds page tree').toBeTruthy();
    expect(home.includes('_ns_renderfx_t_component_n_main_v_0_0_1'), 'app ref in tree').toBeTruthy();
    expect(/src="https?:\/\//.test(home), 'static shell uses RELATIVE script srcs (portable)').toBe(false);
    // new-style boot: loader from the root script facet folder + systemjs-module entries,
    // #pageContent BEFORE the loader, no root-level system.js/bootstrap.js in the HTML
    const HOME_SCRIPT = '_ns_renderfx_t_script_n_main_v_0_0_1';
    expect(home.includes(`src="modules/${HOME_SCRIPT}/system.js?v=`), 'loader referenced from the script facet folder (relative, content-addressed)').toBeTruthy();
    expect(home.includes(`type="systemjs-module" src="modules/${HOME_SCRIPT}/${HOME_SCRIPT}.js?v=`), 'script facet entry emitted, content-addressed').toBeTruthy();
    expect(home.indexOf('id="pageContent"') < home.indexOf(`modules/${HOME_SCRIPT}/system.js`), '#pageContent precedes the loader').toBeTruthy();
    expect(home.includes('bootstrap.js'), 'no legacy bootstrap in a new-style static shell').toBe(false);
    expect(home.includes('EventSource'), 'no livereload in static HTML').toBe(false);
    // declared browser closure: preload hints down to transitive deps + tree css
    expect(home.includes(`<link rel="preload" as="script" href="modules/${HOME_SCRIPT}/${HOME_SCRIPT}.js?v=`),
      'entry artifact preloaded (relative, content-addressed)').toBeTruthy();
    // the preload and the entry that uses it are ONE address — a mismatch would fetch twice and
    // leave the preload's integrity unchecked
    const preloaded = new RegExp(`href="(modules/${HOME_SCRIPT}/${HOME_SCRIPT}\\.js\\?v=[^"]+)"`).exec(home)?.[1];
    expect(preloaded && home.includes(`type="systemjs-module" src="${preloaded}"`), 'the entry script uses the preloaded address').toBeTruthy();
    expect(/<link rel="preload" as="script" href="modules\/[^"]*react-dom_client[^"]*" integrity="sha256-[^"]+" crossorigin="anonymous">/.test(home),
      'transitive dependency (react-dom/client via runtime/react) preloaded (flat layout)').toBeTruthy();
    const HELLO_CMP = '_ns_renderfx_t_component_n_hello_v_0_0_1';
    expect(new RegExp(`<link rel="stylesheet" href="modules/${HELLO_CMP}/${HELLO_CMP}\\.css(\\?v=[^"]+)?" crossorigin="anonymous">`).test(home),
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
    expect(!exists('public/system.js') && !exists('public/bootstrap.js'),
      'no root-level system.js/bootstrap.js in the dist').toBe(true);
    expect(exists('public/modules/_ns_renderfx_t_component_n_main_v_0_0_1/_ns_renderfx_t_component_n_main_v_0_0_1.js'), 'module artifact shipped').toBeTruthy();
  });

  it('builds script facets: named-register artifacts, catalog entities, co-located loader, seeded closure, re-keyed ssr grain', () => {
    // script facets: built as ORDINARY modules (named register), present as entities
    // in the unified modules.json catalog (scripts.json is dead), the loader
    // (systemjs + named-register + resolver prolog) co-located into each script facet's folder,
    // the dependency closure seeded by the facet's static imports (runtime/react →
    // react-dom/client), and the default ssr grain re-keyed off the script facet.
    const SCRIPT_MAIN = '_ns_renderfx_t_script_n_main_v_0_0_1';
    const SCRIPT_HELLO = '_ns_renderfx_t_script_n_hello_v_0_0_1';
    const catalogIds = new Set(JSON.parse(read('public/modules.json')).map((e) => e.id));
    expect(catalogIds.has(SCRIPT_MAIN) && catalogIds.has(SCRIPT_HELLO), 'script facets are catalog entities').toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'scripts.json')), 'scripts.json is dead (superseded by the unified modules.json catalog)').toBe(false);
    // quote-agnostic: production minify normalizes rollup's single quotes to double
    expect(new RegExp(`System\\.register\\(["']${SCRIPT_MAIN}["']`).test(read(`public/modules/${SCRIPT_MAIN}/${SCRIPT_MAIN}.js`)),
      'script facet artifact is a NAMED register module').toBeTruthy();
    for (const s of [SCRIPT_MAIN, SCRIPT_HELLO]) {
      const loader = read(`public/modules/${s}/system.js`);
      expect(loader.includes('systemjs-module'), 'co-located loader carries the systemjs core (script-type entries)').toBeTruthy();
      expect(loader.includes('pageContent'), 'co-located loader carries the resolver prolog (reads #pageContent)').toBeTruthy();
    }
    const deps = fs.readdirSync(path.join(outDir, 'public', 'modules')).filter((d) => d.startsWith('_ns_package_')); // flat layout
    expect(deps.some((d) => d.includes('a_mosetta_react_start')), '@mosetta/react/start shipped as a dependency artifact').toBeTruthy();
    expect(deps.some((d) => /a_mosetta_react_v/.test(d)), 'the react binding is ONE root artifact (the singleton entry)').toBeTruthy();
    expect(deps.some((d) => d.includes('a_mosetta_react_context') || d.includes('a_mosetta_react_hooks')),
      'the merged subpaths no longer ship as artifacts of their own').toBe(false);
    expect(deps.some((d) => d.includes('react-dom') && d.includes('client')), 'react-dom/client in the closure (seeded via the script facet)').toBeTruthy();
    const reactDomDir = deps.find((d) => d.includes('react-dom') && d.includes('client'));
    expect(read(`public/modules/${reactDomDir}/${reactDomDir}.js`).split('\n').length < 50,
      'production client artifacts are MINIFIED (dev react-dom is thousands of lines)').toBe(true);
    expect(exists('private/modules/_ns_renderfx_t_ssr_n_hello_v_0_0_1/_ns_renderfx_t_ssr_n_hello_v_0_0_1.js'),
      'default ssr grain generated for the component+script module (re-keyed off the script facet)').toBeTruthy();
  });

  it('excludes pages/ collection, devOnly page and prefab; ships the normal prefab', () => {
    expect(exists('public/pages'), 'per-file pages/ collection NOT shipped').toBe(false);
    expect(exists('public/draft.html'), 'devOnly page has no HTML').toBe(false);
    expect(exists('public/prefabs/renderfx/card.json'), 'non-devOnly prefab shipped as JSON under its author').toBeTruthy();
    expect(exists('public/prefabs/renderfx/sandbox.json'), 'devOnly prefab excluded').toBe(false);
  });
});
