import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
let bundled;
const api = () => bundled ??= esbuild.build({
  stdin: { contents: `export { createStoreCapability, storeGrantFor } from './packages/server/src/storeGrant';
    export { StoreCapabilityCore } from './packages/stores/src/stores';
    export { parsePreviewToken, previewDocPath } from './packages/server/src/previewToken';`,
  resolveDir: root, sourcefile: 'factory-preview-fixture.ts', loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
}).then(result => import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')));

export async function factoryStoreGrant(onGrant) {
  const { createStoreCapability, storeGrantFor } = await api();
  return (grant, request, view, assets) => {
    onGrant?.(grant, request, view);
    return createStoreCapability(storeGrantFor(grant, request, view, assets));
  };
}

// These Factory-only fixtures stand in for a host admitting one seeded preview selector.
// Real primary proof, expiry and saved-target checks are exercised by previewTargetE2E.
export async function factoryPreviewGrant(selected) {
  const { createStoreCapability, storeGrantFor, StoreCapabilityCore, parsePreviewToken, previewDocPath } = await api();
  const target = parsePreviewToken(selected);
  if (!target) throw new Error('Invalid seeded preview selector');
  const key = previewDocPath(target);
  return Object.assign((grant, request, view, assets) => {
    const raw = new StoreCapabilityCore({ ...grant, mode: 'read' });
    const reader = { async fetch(asked) {
      const input = await asked.json();
      if (new URL(asked.url).pathname === '/get') return input.key === key ? raw.conditionalGet(key, input.etag) : new Response(null, { status: 404 });
      if (new URL(asked.url).pathname === '/list' && typeof input.prefix === 'string' && key.startsWith(input.prefix)) {
        return Response.json((await raw.list(input.prefix)).filter(one => one.key === key));
      }
      return new Response(null, { status: 404 });
    } };
    const selector = new URL(request.url).searchParams.get('previewToken')
      ?? new URLSearchParams(request.headers.get('x-mosetta-block-origin') ?? '').get('preview');
    const preview = selector === selected ? { reader, isolationKey: 'fixture:' + selected } : undefined;
    return createStoreCapability(storeGrantFor(grant, request, view, assets, undefined, preview));
  }, { viewKey: 'fixture:' + selected });
}
