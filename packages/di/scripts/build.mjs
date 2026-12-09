#!/usr/bin/env node
// Builds standalone @mosetta/di ESM bundle (dist/di.mjs) + TypeScript declarations (dist/di.d.ts)
// and verifies zero runtime imports / zero dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const distDir = path.join(pkgDir, 'dist');
const entryPoint = path.join(pkgDir, 'src', 'di.ts');
const outFile = path.join(distDir, 'di.mjs');
const require = createRequire(import.meta.url);

function loadEsbuild() {
  for (const candidate of [
    'esbuild',
    path.join(repoRoot, 'packages', 'integration-tests', 'node_modules', 'esbuild'),
    path.join(repoRoot, 'packages', 'cli', 'node_modules', 'esbuild'),
  ]) {
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error('Could not locate esbuild to build @mosetta/di');
}

function findTscBin() {
  const local = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
  if (fs.existsSync(local)) return local;
  return 'tsc';
}

export function buildDiPackage() {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length > 0) {
    throw new Error(`@mosetta/di must have 0 runtime dependencies, found: ${deps.join(', ')}`);
  }

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const esbuild = loadEsbuild();
  esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    sourcemap: true,
    outfile: outFile,
  });

  const minResult = esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    minify: true,
    write: false,
  });

  const esmCode = fs.readFileSync(outFile, 'utf8');
  if (/^\s*import\s+.*?\s+from\s+['"]/m.test(esmCode)) {
    throw new Error('Standalone dist/di.mjs must not contain any external runtime imports.');
  }

  const minBytes = minResult.outputFiles[0].contents;
  const gzipBytes = zlib.gzipSync(minBytes, { level: 9 });

  execFileSync(findTscBin(), ['-p', path.join(pkgDir, 'tsconfig.build.json')], {
    cwd: pkgDir,
    stdio: 'inherit',
  });

  // Add explicit .js extensions to relative specifiers in emitted .d.ts files so
  // TypeScript NodeNext / Node16 consumers resolve declarations without errors.
  for (const entry of fs.readdirSync(distDir)) {
    if (!entry.endsWith('.d.ts')) continue;
    const file = path.join(distDir, entry);
    const original = fs.readFileSync(file, 'utf8');
    const rewritten = original.replace(
      /(from\s+['"])(\.\.?\/[^'"]+?)(['"])/g,
      (full, pre, spec, post) => (/\.(?:js|mjs|cjs|json)$/.test(spec) ? full : `${pre}${spec}.js${post}`),
    );
    if (rewritten !== original) {
      fs.writeFileSync(file, rewritten, 'utf8');
    }
  }

  if (!fs.existsSync(path.join(distDir, 'di.d.ts'))) {
    throw new Error('Missing dist/di.d.ts after declaration emit.');
  }

  return {
    outFile,
    dtsFile: path.join(distDir, 'di.d.ts'),
    rawBytes: Buffer.byteLength(esmCode),
    minifiedBytes: minBytes.byteLength,
    gzipBytes: gzipBytes.byteLength,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stats = buildDiPackage();
  console.log(
    `@mosetta/di built: dist/di.mjs (${stats.rawBytes} B raw, ${stats.minifiedBytes} B min, ${stats.gzipBytes} B gzip) + dist/di.d.ts`,
  );
}
