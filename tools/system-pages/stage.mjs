import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flush, refreshWorkbench } from './flush.mjs';

export function platformPlan(index) {
  const versions = {};
  for (const name of ['ui-kit-react', 'blog-kit', 'i18n-kit', 'editor', 'platform']) {
    const version = index?.palettes?.['@mosetta/' + name]?.latest;
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Publish @mosetta/${name} to the stage first`);
    versions[name] = version;
  }
  return versions;
}

async function stage(target, command) {
  const domain = target === 'stage-cf' ? 'mosetta.dev' : target === 'stage-vps' ? 'mosetta.link' : null;
  if (!domain || !['check', 'flush'].includes(command)) throw new Error('Expected stage-cf|stage-vps check|flush');
  const read = async (path) => {
    const response = await fetch(`https://code.${domain}/projects/platform/${path}`, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!response.ok) throw new Error(`Stage catalog ${path}: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const versions = platformPlan(JSON.parse(await read('index.json')));
  let digest;
  for (const name of ['editor', 'platform']) {
    const palette = '@mosetta/' + name;
    const bytes = await read(`${palette}@${versions[name]}/site-pages.json`);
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
