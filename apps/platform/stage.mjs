import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactKeyOf } from '../../packages/build/src/moduleName.mjs';
import { releasedIdsOf } from '../../packages/cli/src/staticBuild.mjs';
import { formatDistributionId } from '../../packages/core/src/naming.mjs';

const DEPS_BATCH_SIZE = 12;

const root = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../../packages/cli/bin/mosetta.mjs', import.meta.url));
const packages = ['editor'].map((name) => {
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

function copyIfPresent(srcRoot, dstRoot, key) {
  if (!key) return;
  const src = path.join(srcRoot, ...key.split('/'));
  if (!existsSync(src)) return;
  const dst = path.join(dstRoot, ...key.split('/'));
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

/**
 * Splits large fresh dependency closures (e.g. a lockstep core version bump) into small
 * deps-only pushes so each request stays well within Cloudflare subrequest and VPS wall-clock budgets.
 */
function pushDependencyBatches(distDir, pushArgs) {
  const depsIndexFile = path.join(distDir, 'public', 'deps', 'index.json');
  if (!existsSync(depsIndexFile)) return;
  const depsIndex = JSON.parse(readFileSync(depsIndexFile, 'utf8'));
  const entries = Object.entries(depsIndex.entries ?? {});
  if (entries.length <= DEPS_BATCH_SIZE) return;
  for (let offset = 0; offset < entries.length; offset += DEPS_BATCH_SIZE) {
    const chunk = entries.slice(offset, offset + DEPS_BATCH_SIZE);
    const batchDir = mkdtempSync(path.join(tmpdir(), 'mosetta-platform-deps-'));
    try {
      const pubDir = path.join(batchDir, 'dist', 'public');
      const privDir = path.join(batchDir, 'dist', 'private');
      mkdirSync(path.join(pubDir, 'deps'), { recursive: true });
      mkdirSync(privDir, { recursive: true });
      copyFileSync(path.join(root, 'package.json'), path.join(batchDir, 'package.json'));
      writeFileSync(path.join(pubDir, 'index.json'), JSON.stringify({ version: 1, palettes: {} }));
      writeFileSync(path.join(privDir, 'index.json'), JSON.stringify({ version: 1, palettes: {} }));
      writeFileSync(path.join(pubDir, 'deps', 'index.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(chunk) }));
      for (const [id, entity] of chunk) {
        const isCss = entity?.reference?.type === 'css';
        const codeKey = artifactKeyOf(id, isCss ? 'css' : 'js');
        const jsonKey = artifactKeyOf(id, 'json');
        const mapKey = artifactKeyOf(id, 'js.map');
        copyIfPresent(path.join(distDir, 'public'), pubDir, codeKey);
        copyIfPresent(path.join(distDir, 'public'), pubDir, jsonKey);
        copyIfPresent(path.join(distDir, 'private'), privDir, mapKey);
        const dir = codeKey ? codeKey.slice(0, Math.max(0, codeKey.lastIndexOf('/'))) : '';
        for (const asset of Array.isArray(entity?.assets) ? entity.assets : []) {
          if (typeof asset === 'string' && asset) {
            copyIfPresent(path.join(distDir, 'public'), pubDir, dir ? `${dir}/${asset}` : asset);
          }
        }
      }
      execFileSync(process.execPath, [cli, 'push', '--root', batchDir, '--no-build', ...pushArgs], { stdio: 'inherit' });
    } finally {
      rmSync(batchDir, { recursive: true, force: true });
    }
  }
}

async function stage(target, check) {
  const domain = target === 'stage-cf' ? 'mosetta.dev' : target === 'stage-vps' ? 'mosetta.link' : null;
  if (!domain) throw new Error('Choose stage-cf or stage-vps');
  const catalog = `https://code.${domain}/projects/platform/index.json`;
  const read = () => releasedIdsOf(catalog, { signal: AbortSignal.timeout(30000) });
  const pending = platformPlan(await read());
  if (!pending.length) console.log('All pinned platform palettes are already published.');
  for (const next of pending) {
    // Build as a library so the release includes the versioned Workbench prefab.
    // Exclude any other local palette to keep each upload within the stage request budget.
    const released = await read();
    if (released.has(next)) continue;
    const temp = mkdtempSync(path.join(tmpdir(), 'mosetta-platform-'));
    try {
      const file = path.join(temp, 'exclude.json');
      writeFileSync(file, JSON.stringify({ released: [...released, ...packages.filter((id) => id !== next)] }));
      copyFileSync(path.join(root, 'package.json'), path.join(temp, 'package.json'));
      execFileSync(process.execPath, [cli, 'build', '--root', root, '--released', file,
        '--out', path.join(temp, 'dist'), '--no-showcase'], { stdio: 'inherit' });
      const pushArgs = ['--target-path', 'platform', '--target', target === 'stage-cf' ? 'stage' : target,
        '--cabinet', `https://platform.${domain}`, '--api', `https://api.${domain}`, ...(check ? ['--check'] : [])];
      if (!check) pushDependencyBatches(path.join(temp, 'dist'), pushArgs);
      execFileSync(process.execPath, [cli, 'push', '--root', temp, '--no-build', ...pushArgs], { stdio: 'inherit' });
      if (!check && !(await read()).has(next)) throw new Error(`Missing release after push: ${next}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stage(process.argv[2], process.argv.includes('--check'));
}
