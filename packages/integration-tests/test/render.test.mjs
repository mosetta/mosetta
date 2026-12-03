// Drive the THIN RUNNER against a live static provider, in node (the same fetch-handler that runs
// in workerd; isolates emulated by fakeWorkerLoader). Proves the WHOLE new chain on a real build:
// runner → router monolith (fetched from content-private) → verdict → ssr isolate → shell HTML
// pointing at the provider, with the page tree embedded.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticProviderHandler } from './harness/staticProvider.mjs';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('render worker (node execution of the Workers handler)', () => {
  let provider = null;
  let worker = null;
  let env = null;

  beforeAll(async () => {
    provider = await createStaticProviderHandler({ ...nodeBinding, root });
    const loader = fakeWorkerLoader();
    env = { DEFAULT_PROVIDER_ORIGIN: `${provider.origin}/`, LOADER: loader };
    worker = new FactoryGate(loader, `${provider.origin}/`, provider.fetch);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await provider?.close();
  });

  it('renders "/" into a shell HTML with the page tree embedded and hostBase stamped', async () => {
    const res = await worker.fetch(new Request('http://app.local/'), env);
    expect(res.status, 'home renders 200').toBe(200);
    expect(res.headers.get('content-type'), 'html content-type').toMatch(/text\/html/);
    const html = await res.text();
    // The root's script facet drives the boot — the loader from the facet's OWN folder
    // (content-addressed: `?v=<hash>`), entries as systemjs-module tags, #pageContent
    // BEFORE the loader (the resolver prolog reads it synchronously), no bootstrap.js
    const SCRIPT_MAIN = '@fixture/renderapp@0.0.1/main/script';
    expect(html.includes(`${provider.origin}/${entityDirOf(SCRIPT_MAIN)}/loader.js`), 'loader from the root script facet folder').toBe(true);
    expect(
      html.includes(`type="mosetta-module" src="${provider.origin}/${artifactKeyOf(SCRIPT_MAIN, 'js')}?v=`),
      'root script facet emitted as a mosetta-module entry',
    ).toBe(true);
    expect(
      html.indexOf('id="pageContent"') < html.indexOf(`${entityDirOf(SCRIPT_MAIN)}/loader.js`),
      '#pageContent precedes the loader',
    ).toBe(true);
    expect(/src="(?:https?:\/\/[^"]+\/)?bootstrap\.js/.test(html), 'no legacy bootstrap on a new-style page').toBe(false);
    expect(
      html.includes(`"hostBase":"${provider.origin}/"`) || html.includes(`hostBase&quot;:&quot;${provider.origin}/`),
      'shell stamps the host distributive root into the page envelope',
    ).toBe(true);
    expect(html.includes('id="pageContent"'), 'page content script present').toBe(true);
    expect(html.includes('@fixture/renderapp@0.0.1/main'), 'page tree (app ref) embedded').toBe(true);
    expect(html.includes('__mosetta__/reload'), 'shell carries NO livereload (the dev prolog listens to SSE itself)').toBe(false);
    const loaderJs = await (await provider.fetch(`${provider.origin}/${entityDirOf(SCRIPT_MAIN)}/loader.js`)).text();
    expect(loaderJs.includes('__mosetta__/reload'), 'dev loader prolog carries the SSE listener').toBe(true);
  });

  it('answers an unknown route with an honest 404 — no page is guessed for it', async () => {
    // the route table has no catch-all (`/{...all}`), so nothing matches: the router's own 404,
    // never the first page's shell (the old SPA fallback hid every broken link behind a 200)
    const res2 = await worker.fetch(new Request('http://app.local/some/spa/route'), env);
    expect(res2.status, 'unknown route is a 404, not a fallback page').toBe(404);
  });
});
