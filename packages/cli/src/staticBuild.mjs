/**
 * @doc mosetta build
 *
 * `mosetta build [--root <dir>] [--out <dir>] [--no-typecheck] [--released <descriptor url|file>]`
 * — the deployable build of a tile palette or a site into `<root>/dist`, in two folders that
 * never cross the trust boundary: `dist/public/` is what browsers may load (tile side artifacts,
 * package tiles, stylesheets, the tile host descriptor `modules.json`, the pages as HTML), and
 * `dist/private/` holds what only the factory runs (server sides, root renderers). A clean type
 * check gates it — nothing is emitted over a type error (`--no-typecheck` to bypass).
 * `--released` points at a tile host descriptor the build goes into: the palettes and packages it
 * already holds are not built again, which is how a project's palette is built over a platform's.
 */

import fs from 'node:fs';
import path from 'node:path';
import { build } from '@mosetta/build';
import { PackagesResolver } from '@mosetta/build/packagesResolver';
import { loadBuildConfig } from './buildConfigLoader.mjs';
import { scanCatalog } from '@mosetta/build/scanner';
import { frameworkResolutions } from './scanner.mjs';
import { importServer, SERVER_RENDER_ENTRY } from './serverPackage.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';
import { evaluateModule } from './evaluate.mjs';

const isAbstractRoute = (pattern) => typeof pattern === 'string' && pattern.includes('{');

/**
 * Static publish / SSG. Produces a deployable static distributive in <root>/dist, split
 * into two top-level folders so nothing crosses the trust boundary on deploy:
 *   dist/public/   — client-facing static (modules + co-located loaders + dependencies + non-devOnly
 *                    prefabs + per-concrete-route <name>.html + pages.json). Its CONTENTS deploy to the CDN.
 *   dist/private/  — server-only artifacts (server-action monoliths). Deploy to the private store (S3), not
 *                    the public CDN. Empty for a pure SPA (server modules are devOnly / excluded here).
 * devOnly assets and the per-file pages/ collection are NOT shipped. Abstract (param) routes would go into
 * a catch-all index.html — deferred until the client router + patterns land.
 */
/**
 * The ids a tile host descriptor names — read from a file or an https address — as a build takes
 * them for `released`: a tile palette built for a platform skips the palettes and published
 * packages the platform already holds.
 */
export async function releasedIdsOf(where) {
  const text = /^https?:\/\//.test(where)
    ? await (async () => {
      const res = await fetch(where);
      if (!res.ok) throw new Error(`build: --released ${where} answered ${res.status}`);
      return res.text();
    })()
    : fs.readFileSync(where, 'utf8');
  const entries = JSON.parse(text);
  if (!Array.isArray(entries)) throw new Error(`build: --released ${where} is not a tile host descriptor (an array)`);
  return new Set(entries.map((entry) => entry?.id).filter((id) => typeof id === 'string'));
}

/** `released` — the ids already where the build goes (releasedIdsOf): not built again */
export async function staticBuild(root, { outDir, log = sectionLog('cli'), quiet = false, fileSystem, engine, frameworkDir, released = null }) {
  // quiet (tests): summaries stay silent, build errors are still thrown as exceptions
  const out = quiet ? silentLog : log;
  const dist = outDir || path.join(root, 'dist');
  const buildConfig = await loadBuildConfig(root);
  // the package catalog is fresh per build iteration; the prod closure sees dependencies only:
  // importing a devDep fails with a "move it to dependencies" explanation
  const resolver = new PackagesResolver({
    fileSystem,
    catalog: { ...scanCatalog({ fileSystem, root, frameworkDir, includeDev: false }), framework: frameworkResolutions() },
  });
  const state = await build(root, { mode: 'production', log: out, fileSystem, resolver, engine, frameworkDir, buildConfig, evaluate: evaluateModule, released });
  const report = renderBuildReport(state.report);
  if (report && !quiet) sectionLog('assets')(report);

  fs.rmSync(dist, { recursive: true, force: true });
  const write = (rel, content) => {
    const p = path.join(dist, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  // 1) copy build artifacts as-is (FS keys already carry the public/ | private/ split), EXCEPT the
  // per-file public/pages/ collection and devOnly prefabs. system.js is a public/ artifact → shipped here.
  const devOnlyPrefabFiles = new Set(
    state.prefabs.filter((p) => p.json && p.json.devOnly).map((p) => `public/prefabs/${p.namespace}/${p.name}.json`),
  );
  for (const [rel, content] of state.fs.files) {
    if (rel.startsWith('public/pages/')) continue; // pages collection is not shipped (HTML + pages.json instead)
    if (devOnlyPrefabFiles.has(rel)) continue; // devOnly prefabs excluded from the distributive
    write(rel, content);
  }

  // 2) pages → HTML (concrete routes, flat in public/) + pages.json (all non-devOnly pages, for SPA router).
  // Render via @mosetta/server (the SAME renderer the dev worker uses), with relative refs.
  const { module: server, cleanup } = await importServer(SERVER_RENDER_ENTRY);
  const shipped = state.pages.filter((p) => !(p.json && p.json.devOnly));
  // the unified entity catalog: boot tags + preload + styles + the slice into the envelope
  const catalog = JSON.parse(state.fs.get('public/modules.json') ?? '[]');
  let html = 0;
  let skipped = 0;
  try {
    for (const pg of shipped) {
      if (isAbstractRoute(pg.json.pattern)) { skipped++; continue; } // → index.html later (deferred)
      write(`public/${pg.name}.html`, server.renderPage(pg.json, { providerOrigin: '', catalog }));
      html++;
    }
  } finally {
    cleanup();
  }
  write('public/pages.json', JSON.stringify(shipped.map((p) => p.json)));

  out(`mosetta build → ${path.relative(root, dist) || dist}: ${html} page HTML, ${shipped.length} page(s) in pages.json`
    + (skipped ? `, ${skipped} abstract route(s) skipped (need index.html — deferred)` : '')
    + `, ${state.pages.length - shipped.length} devOnly page(s) excluded`);

  return { dist, htmlCount: html, pages: shipped.length };
}
