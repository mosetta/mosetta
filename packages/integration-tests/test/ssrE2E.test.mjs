// SSR epic stage 5 — the WHOLE chain on pure Node.js (`@mosetta/dev-runtime` + `FactoryGate`):
//   browser → runner (thin) → router isolate (PageRenderStrategy: effective-ssr walk +
//   dependencies.json closure) → verdict with sibling refs → runner composes the ssr isolate
//   (universal glue + closure) → MiniSystem links → Component streamed into #root → browser.
// Pins: real server markup on the wire (settings, provider-absolute assets), the ssrRendered
// envelope stamp, holes excluded, isolate caching across requests, and the non-ssr page keeping
// the empty-#root shell.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticProviderHandler } from './harness/staticProvider.mjs';
import { createNodeRunner } from './harness/nodeRunner.mjs';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const HELLO = '@fixture/renderapp@0.0.1/hello/component';
const SCRIPT_MAIN = '@fixture/renderapp@0.0.1/main/script';

describe('SSR E2E through Node worker runner (stage 5)', () => {
  let provider = null;
  let runner = null;

  beforeAll(async () => {
    provider = await createStaticProviderHandler({ ...nodeBinding, root });
    runner = await createNodeRunner({
      providerOrigin: `${provider.origin}/`,
      providerFetch: provider.fetch,
      limits: { enforceSsrf: false, maxCpuMs: 5_000 },
    });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await runner?.close();
    await provider?.close();
  });

  // 1) the effective-ssr page: server markup INSIDE #root, holes excluded
  it('/ssrdemo: runner → router closure verdict → ssr isolate (+real action loop) → markup in #root', async () => {
    const res = await runner.fetch('/ssrdemo');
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
      rootSlice.includes(`${provider.origin}/${entityDirOf(HELLO)}/icon`),
      'asset URLs are provider-absolute (import.meta.url via MiniSystem)',
    ).toBe(true);
    expect(html.includes('"ssrRendered":true'), 'envelope stamped: the server actually rendered').toBe(true);
    expect(
      html.includes(`${provider.origin}/${entityDirOf(SCRIPT_MAIN)}/loader.js`),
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
    const again = await (await runner.fetch('/ssrdemo')).text();
    expect(again.includes('ssr-e2e-greeting'), 'cached isolate serves the same server render').toBe(true);
  });

  // 3) the non-ssr page: single-entry verdict → the degenerate empty-#root shell, as ever
  it('non-ssr page keeps the empty-#root shell', async () => {
    const home = await (await runner.fetch('/')).text();
    expect(home.includes('<div id="root"></div>'), 'no root ssr:true → empty shell (client renders)').toBe(true);
    expect(home.includes('"ssrRendered":false'), 'envelope honest about not rendering').toBe(true);
  });
});
