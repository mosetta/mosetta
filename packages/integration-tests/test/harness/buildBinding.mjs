import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NodeFileSystem } from '../../../cli/src/host/nodeFileSystem.mjs';
import { createEsbuildEngine } from '../../../cli/src/esbuildEngine.mjs';
import { frameworkResolutions, frameworkFileOf } from '../../../cli/src/scanner.mjs';
import { scanCatalog } from '../../../build/src/scanner.mjs';
import { PackagesResolver, packageDirOf } from '../../../build/src/packagesResolver.mjs';

// Binds the build to the environment for tests. The builder has NO defaults: the environment
// is supplied from outside — in prod that is the CLI wrapper, here the test one. One object for
// the whole suite so the node coupling is visible in one place, not smeared over thirty calls.
const fileSystem = new NodeFileSystem();
const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));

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

export const nodeBinding = { fileSystem, resolver, engine: await createEsbuildEngine(), frameworkDir, quiet: true };
