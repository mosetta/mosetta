import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flush, refreshWorkbench } from './flush.mjs';

const CANONICAL_STAGE_OWNERS = Object.freeze({
  'ui-kit-react': 'ui-kit',
  'blog-kit': 'blog-kit',
  'i18n-kit': 'i18n-kit',
  editor: 'editor',
  platform: 'platform',
});

export function platformPlan(index, canonicalIndices = null) {
  const versions = {};
  for (const name of ['ui-kit-react', 'blog-kit', 'i18n-kit', 'editor', 'platform']) {
    const palette = '@mosetta/' + name;
    const owner = CANONICAL_STAGE_OWNERS[name];
    const version = canonicalIndices?.get?.(owner)?.palettes?.[palette]?.latest
      ?? index?.palettes?.[palette]?.latest;
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Publish ${palette} to the stage first`);
    versions[name] = version;
  }
  return versions;
}

async function stage(target, command) {
  const domain = target === 'stage-cf' ? 'mosetta.dev' : target === 'stage-vps' ? 'mosetta.link' : null;
  if (!domain || !['check', 'flush'].includes(command)) throw new Error('Expected stage-cf|stage-vps check|flush');
  const readFrom = async (project, path) => {
    const response = await fetch(`https://code.${domain}/projects/${project}/${path}`, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!response.ok) throw new Error(`Stage catalog ${project}/${path}: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const tryReadJson = async (project, path) => {
    const response = await fetch(`https://code.${domain}/projects/${project}/${path}`, { signal: AbortSignal.timeout(30_000), redirect: 'error' }).catch(() => null);
    return response?.ok ? response.json() : null;
  };
  const platformIndex = JSON.parse(await readFrom('platform', 'index.json'));
  const canonicalIndices = new Map([['platform', platformIndex]]);
  for (const owner of new Set(Object.values(CANONICAL_STAGE_OWNERS))) {
    if (owner === 'platform') continue;
    const idx = await tryReadJson(owner, 'index.json');
    if (idx) canonicalIndices.set(owner, idx);
  }
  const versions = platformPlan(platformIndex, canonicalIndices);
  let digest;
  for (const name of ['editor', 'platform']) {
    const palette = '@mosetta/' + name;
    const owner = CANONICAL_STAGE_OWNERS[name];
    const sourceProject = canonicalIndices.get(owner)?.palettes?.[palette]?.latest ? owner : 'platform';
    const bytes = await readFrom(sourceProject, `${palette}@${versions[name]}/site-pages.json`);
    if (name === 'editor') digest = createHash('sha256').update(bytes).digest('hex');
    const bundle = JSON.parse(bytes);
    if (bundle.palette !== palette || bundle.version !== versions[name] || !bundle.entries.some(({ name: entry }) => entry === 'workbench')) {
      throw new Error(`Missing Workbench in ${palette}@${versions[name]}`);
    }
  }
  console.log('Verified independently published stage palettes', versions);
  if (command === 'flush') {
    const api = `https://api.${domain}`;
    await flush({ site: 'platform', version: versions.platform }, { api });
    await refreshWorkbench(api, versions.editor, digest);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stage(process.argv[2], process.argv[3]);
}
