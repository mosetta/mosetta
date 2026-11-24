// Drive the THIN RUNNER against a live static provider, in node (the same fetch-handler that runs
// in workerd; isolates emulated by fakeWorkerLoader). Proves the WHOLE new chain on a real build:
// runner → router monolith (fetched from content-private) → verdict → ssr isolate → shell HTML
// pointing at the provider, with the page tree embedded.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { importServer } from '../../cli/src/serverPackage.mjs';
import { SERVER_WORKER_ENTRY } from './harness/buildWorker.mjs';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('render worker (node execution of the Workers handler)', () => {
  let provider = null;
  let cleanup = null;
  let worker = null;
  let env = null;

  beforeAll(async () => {
    provider = await startStaticProvider({ ...nodeBinding, root, port: await freePort() });
    env = { DEFAULT_PROVIDER_ORIGIN: `${provider.origin}/`, LOADER: fakeWorkerLoader() };

    // the same @mosetta/server worker bundled for workerd, here imported + driven in node (Web API)
    const imported = await importServer(SERVER_WORKER_ENTRY);
    cleanup = imported.cleanup;
    worker = imported.module.default;
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    cleanup?.();
    provider?.watcher.close();
    provider?.server.close();
  });

  it('renders "/" into a shell HTML with the page tree embedded and hostBase stamped', async () => {
    const res = await worker.fetch(new Request('http://app.local/'), env);
    expect(res.status, 'home renders 200').toBe(200);
    expect(res.headers.get('content-type'), 'html content-type').toMatch(/text\/html/);
    const html = await res.text();
    // The root's script facet drives the boot — the loader from the facet's OWN folder
    // (content-addressed: `?v=<hash>`), entries as systemjs-module tags, #pageContent
    // BEFORE the loader (the resolver prolog reads it synchronously), no bootstrap.js
    const SCRIPT_MAIN = '_ns_renderfx_t_script_n_main_v_0_0_1';
    expect(html.includes(`${provider.origin}/modules/${SCRIPT_MAIN}/system.js`), 'loader from the root script facet folder').toBe(true);
    expect(
      html.includes(`type="systemjs-module" src="${provider.origin}/modules/${SCRIPT_MAIN}/${SCRIPT_MAIN}.js?v=`),
      'root script facet emitted as a systemjs-module entry',
    ).toBe(true);
    expect(
      html.indexOf('id="pageContent"') < html.indexOf(`modules/${SCRIPT_MAIN}/system.js`),
      '#pageContent precedes the loader',
    ).toBe(true);
    expect(html.includes('bootstrap.js'), 'no legacy bootstrap on a new-style page').toBe(false);
    expect(
      html.includes(`"hostBase":"${provider.origin}/"`) || html.includes(`hostBase&quot;:&quot;${provider.origin}/`),
      'shell stamps the host distributive root into the page envelope',
    ).toBe(true);
    expect(html.includes('id="pageContent"'), 'page content script present').toBe(true);
    expect(html.includes('_ns_renderfx_t_component_n_main_v_0_0_1'), 'page tree (app ref) embedded').toBe(true);
    expect(html.includes('__mosetta__/reload'), 'shell carries NO livereload (the dev prolog listens to SSE itself)').toBe(false);
    const loaderJs = await (await fetch(`${provider.origin}/modules/${SCRIPT_MAIN}/system.js`)).text();
    expect(loaderJs.includes('__mosetta__/reload'), 'dev loader prolog carries the SSE listener').toBe(true);
  });

  it('answers an unknown route with an honest 404 — no page is guessed for it', async () => {
    // the route table has no catch-all (`/{...all}`), so nothing matches: the router's own 404,
    // never the first page's shell (the old SPA fallback hid every broken link behind a 200)
    const res2 = await worker.fetch(new Request('http://app.local/some/spa/route'), env);
    expect(res2.status, 'unknown route is a 404, not a fallback page').toBe(404);
  });
});
