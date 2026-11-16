// SSR epic stage 5 — the WHOLE chain on REAL workerd:
//   browser → runner (thin) → router isolate (PageRenderStrategy: effective-ssr walk +
//   dependencies.json closure) → verdict with sibling refs → runner composes the ssr isolate
//   (universal glue + closure) → MiniSystem links → Component streamed into #root → browser.
// Pins: real server markup on the wire (settings, provider-absolute assets), the ssrRendered
// envelope stamp, holes excluded, isolate caching across requests, and the non-ssr page keeping
// the empty-#root shell. Needs real workerd — NOT in the node-only run.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { buildRenderWorker } from '../../cli/src/buildWorker.mjs';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const HELLO = '_ns_renderfx_t_component_n_hello_v_0_0_1';

describe('SSR E2E through workerd (stage 5)', () => {
  let port = 0;
  let provider = null;
  let child = null;

  beforeAll(async () => {
    port = await freePort();
    provider = await startStaticProvider({ ...nodeBinding, root, port: await freePort() });
    const workerCode = await buildRenderWorker({ mode: 'development' });
    const { configPath } = writeWorkerdConfig({ workerCode, port, providerOrigin: `${provider.origin}/` });
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath, port });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (child) child.kill('SIGKILL');
    provider?.watcher.close();
    provider?.server.close();
  });

  // 1) the effective-ssr page: server markup INSIDE #root, holes excluded
  it('/ssrdemo: runner → router closure verdict → ssr isolate (+real action loop) → markup in #root', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/ssrdemo`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const rootStart = html.indexOf('<div id="root"');
    const rootSlice = html.slice(rootStart, html.indexOf('<script id="pageContent"', rootStart));
    expect(
      rootSlice.includes('hello-box') && rootSlice.includes('ssr-e2e-greeting'),
      'REAL server markup on the wire (component + node settings) — full chain through workerd',
    ).toBe(true);
    expect(rootSlice.includes('hole-not-on-server'), 'ssr:false hole absent from server markup').toBe(false);
    expect(
      rootSlice.includes(`${provider.origin}/modules/${HELLO}/icon`),
      'asset URLs are provider-absolute (import.meta.url via MiniSystem)',
    ).toBe(true);
    expect(html.includes('"ssrRendered":true'), 'envelope stamped: the server actually rendered').toBe(true);
    expect(
      html.includes(`${provider.origin}/modules/_ns_renderfx_t_script_n_main_v_0_0_1/system.js`),
      'new-style boot: the loader rides the root script facet folder',
    ).toBe(true);
    // the ssr isolate executed the REAL action through the runner's own endpoint
    // (loopback fetch → ServerActionStrategy → action isolate → Zod → result) and shipped DATA
    expect(
      rootSlice.includes('action-answer=greetings-ssr'),
      'server-executed action data on the wire — full loop runner → ssr isolate → runner → monolith',
    ).toBe(true);
    expect(rootSlice.includes('action-loading'), 'no Loading state shipped — the render waited').toBe(false);
    expect(
      rootSlice.includes('client-action=loading'),
      'the START_FROM_CLIENT query ships as Loading — the client will start it',
    ).toBe(true);
    const headSlice = html.slice(0, html.indexOf('</head>'));
    expect(
      headSlice.includes('id="mosettaActionCache"') && headSlice.includes('greetings-ssr'),
      'the action cache script rode the head channel to the browser',
    ).toBe(true);
  });

  // 2) isolate caching: the second request runs through the CACHED isolate (same markup)
  it('second request → cached ssr isolate, same markup', async () => {
    const again = await (await fetch(`http://127.0.0.1:${port}/ssrdemo`)).text();
    expect(again.includes('ssr-e2e-greeting'), 'cached isolate serves the same server render').toBe(true);
  });

  // 3) the non-ssr page: single-entry verdict → the degenerate empty-#root shell, as ever
  it('non-ssr page keeps the empty-#root shell', async () => {
    const home = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    expect(home.includes('<div id="root"></div>'), 'no root ssr:true → empty shell (client renders)').toBe(true);
    expect(home.includes('"ssrRendered":false'), 'envelope honest about not rendering').toBe(true);
  });
});
