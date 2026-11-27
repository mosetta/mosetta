import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..', '..');
const outDir = path.join(root, 'dist');
const require = createRequire(import.meta.url);

function loadEsbuild() {
  for (const candidate of [
    'esbuild',
    path.join(repoRoot, 'packages', 'build', 'node_modules', 'esbuild'),
    path.join(repoRoot, 'packages', 'integration-tests', 'node_modules', 'esbuild'),
  ]) {
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error('esbuild not found');
}

const esbuild = loadEsbuild();
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'bin/telemetry-ingest.mjs')],
  outfile: path.join(outDir, 'ingest.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: '#!/usr/bin/env node' },
});
console.info(`[telemetry] bundled ${path.join(outDir, 'ingest.mjs')}`);
