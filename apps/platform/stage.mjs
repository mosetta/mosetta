import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releasedIdsOf } from '../../packages/cli/src/staticBuild.mjs';
import { formatDistributionId } from '../../packages/core/src/naming.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../../packages/cli/bin/mosetta.mjs', import.meta.url));
const packages = ['framework', 'editor'].map((name) => {
  const pkg = JSON.parse(readFileSync(path.join(root, '../../packages', name, 'package.json'), 'utf8'));
  return formatDistributionId(pkg.name, pkg.version);
});
const dependencies = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies;

/** The independent kit publishers own their immutable versions, including their source metadata. */
export function platformPlan(released) {
  for (const name of ['@mosetta/ui-kit-react', '@mosetta/blog-kit', '@mosetta/i18n-kit']) {
    const version = dependencies[name];
    if (!released.has(formatDistributionId(name, version))) throw new Error(`Publish ${name}@${version} to the stage first`);
  }
  return packages.filter((id) => !released.has(id));
}

async function stage(target, check) {
  const domain = target === 'stage-cf' ? 'mosetta.dev' : target === 'stage-vps' ? 'mosetta.link' : null;
  if (!domain) throw new Error('Choose stage-cf or stage-vps');
  const catalog = `https://code.${domain}/projects/platform/index.json`;
  const read = () => releasedIdsOf(catalog, { signal: AbortSignal.timeout(30000) });
  const pending = platformPlan(await read());
  if (!pending.length) console.log('All pinned platform palettes are already published.');
  for (const next of pending) {
    // Build as a library so the release includes the versioned Workbench or updater prefab.
    // Exclude the other local palette to keep each upload within the stage request budget.
    const released = await read();
    if (released.has(next)) continue;
    const temp = mkdtempSync(path.join(tmpdir(), 'mosetta-platform-'));
    try {
      const file = path.join(temp, 'exclude.json');
      writeFileSync(file, JSON.stringify({ released: [...released, ...packages.filter((id) => id !== next)] }));
      copyFileSync(path.join(root, 'package.json'), path.join(temp, 'package.json'));
      execFileSync(process.execPath, [cli, 'build', '--root', root, '--released', file,
        '--out', path.join(temp, 'dist'), '--no-showcase'], { stdio: 'inherit' });
      execFileSync(process.execPath, [cli, 'push', '--root', temp, '--no-build', '--target-path', 'platform',
        '--target', target === 'stage-cf' ? 'stage' : target, '--cabinet', `https://platform.${domain}`,
        '--api', `https://api.${domain}`, ...(check ? ['--check'] : [])], { stdio: 'inherit' });
      if (!check && !(await read()).has(next)) throw new Error(`Missing release after push: ${next}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stage(process.argv[2], process.argv.includes('--check'));
}
