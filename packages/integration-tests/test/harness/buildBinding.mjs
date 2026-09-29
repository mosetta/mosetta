import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NodeFileSystem } from '../../../cli/src/host/nodeFileSystem.mjs';
import { createWasmEngine } from '../../../cli/src/wasmEngine.mjs';
import { frameworkResolutions, frameworkFileOf } from '../../../cli/src/scanner.mjs';
import { scanCatalog } from '../../../build/src/scanner.mjs';
import { PackagesResolver, packageDirOf } from '../../../build/src/packagesResolver.mjs';

// Binds the build to the environment for tests. The builder has NO defaults: the environment
// is supplied from outside — in prod that is the CLI wrapper, here the test one. One object for
// the whole suite so the node coupling is visible in one place, not smeared over thirty calls.
const fileSystem = new NodeFileSystem();
// where the packages that import GENERATED facets live: the builder does not infer its own
// location, the caller supplies the directory
const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));

// The catalog comes from the portable scanner (lock + sources through the port), as in the CLI
// and as it will be in the isolate. Direct build() tests build DIFFERENT fixtures with one
// resolver, so the catalog is the union of scans of all fixtures with a mosetta.json (per-directory
// edges do not conflict: the same importer yields the same targets).
const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const edges = {};
for (const e of fs.readdirSync(fixturesDir, { withFileTypes: true })) {
  if (!e.isDirectory() || !fs.existsSync(path.join(fixturesDir, e.name, 'mosetta.json'))) continue;
  const scanned = scanCatalog({ fileSystem, root: path.join(fixturesDir, e.name), frameworkDir });
  for (const [dir, bucket] of Object.entries(scanned.edges)) Object.assign((edges[dir] ??= {}), bucket);
}
const resolver = new PackagesResolver({
  fileSystem,
  catalog: { edges, framework: frameworkResolutions() },
});

// the engine is the same single wasm as in the CLI and the isolate: tests build the graph with
// exactly the prod code. quiet: build summaries (the [assets] table, static counters) are noise
// in test logs, burying the useful part; errors ([esbuild], [workerd]) stay loud
export const nodeBinding = { fileSystem, resolver, engine: await createWasmEngine(), frameworkDir, quiet: true };
