import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const packages = path.join(root, 'node_modules', '@mosetta');
const cli = path.join(root, 'packages/cli/bin/mosetta.mjs');

export const CODE_TARGETS = [
  ...['ui-kit-react', 'blog-kit', 'i18n-kit', 'editor'].map((name) => ({
    name, appDir: path.join(packages, name), prefix: 'projects/platform/',
  })),
  { name: 'platform', appDir: process.env.MOSETTA_PLATFORM_APP_DIR, prefix: 'projects/platform/' },
  { name: 'api', appDir: path.join(root, 'apps/api'), prefix: 'projects/api/' },
];

export async function buildSeed(target, outDir, released) {
  const { releasedIdsOf } = await import('../../packages/cli/src/staticBuild.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-seed-'));
  try {
    const descriptor = path.join(temp, 'released.json');
    fs.writeFileSync(descriptor, JSON.stringify({ released: target.name === 'api' ? [] : [...released] }));
    const app = fs.realpathSync(target.appDir);
    execFileSync(process.execPath, [cli, 'build', '--root', app, '--out', outDir, '--no-typecheck',
      '--released', descriptor, '--no-showcase'], { cwd: root, stdio: 'inherit' });
    if (target.name !== 'api') {
      for (const id of await releasedIdsOf(path.join(outDir, 'public/index.json'))) released.add(id);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = path.resolve(process.argv[2]);
  const released = new Set();
  for (const target of CODE_TARGETS) {
    if (target.appDir) await buildSeed(target, path.join(output, target.name), released);
  }
  fs.copyFileSync(path.join(packages, 'editor/site-pages.json'), path.join(output, 'site-pages.json'));
}
