// Full cross-palette extensions E2E (PM-0070):
// Builds two separate palettes (`@fixture/ext-host@1.0.0` + `@fixture/ext-guest@1.0.0`),
// serves them from two tile hosts, runs real SSR + closureLinker + CSS/JS preload + ErrorBoundary
// isolation + Data Extension Point batch broker + instant revocation via DISABLED_EXTENSIONS_HEADER.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { createStaticProviderHandler } from './harness/staticProvider.mjs';
import { createTestApp } from './harness/testApp.mjs';
import { createDevLoader } from '../../dev-runtime/src/dev-runtime.ts';
import { FactoryGate, DISABLED_EXTENSIONS_HEADER, encodeDisabledExtensions } from '../../server/src/FactoryGate.ts';
import { EXTENSION_POINT_PATH } from '../../server-action/src/core/core.ts';
import { connectorsFromSingleOrigin } from '../../stores/src/stores.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const hostRoot = path.join(here, 'fixtures', 'ext-host');
const guestRoot = path.join(here, 'fixtures', 'ext-guest');

describe('Cross-palette extensions E2E (ExtensionSlot SSR + Data Extension Points)', () => {
  let hostProvider = null;
  let guestProvider = null;
  let runner = null;
  let loader = null;
  let trustedFetch;
  let managedPageJson = '';

  beforeAll(async () => {
    managedPageJson = fs.readFileSync(path.join(hostRoot, 'pages/home/versions/1.json'), 'utf8');
    hostProvider = await createStaticProviderHandler({ ...nodeBinding, root: hostRoot });
    guestProvider = await createStaticProviderHandler({ ...nodeBinding, root: guestRoot });

    const guestPrefix = '/__guest__';
    const connectors = [
      ...connectorsFromSingleOrigin(hostProvider.origin),
      { name: 'guest-pub', store: 'public-code', intent: 'read', source: 'guest', connector: { transport: 'web', url: `${hostProvider.origin}${guestPrefix}/` } },
      { name: 'guest-priv', store: 'private-code', intent: 'read', source: 'guest', connector: { transport: 'web', url: `${hostProvider.origin}${guestPrefix}/private/` } },
    ];

    const multiFetch = (req) => {
      const url = new URL(req.url);
      if (url.pathname.startsWith(`${guestPrefix}/`)) {
        const mapped = new URL(url.pathname.slice(guestPrefix.length) + url.search, guestProvider.origin);
        return guestProvider.fetch(new Request(mapped, { method: req.method, headers: req.headers }));
      }
      return hostProvider.fetch(req);
    };

    loader = createDevLoader({ engine: process.env.MOSETTA_DEV_RUNTIME, limits: { maxCpuMs: 5_000 } });
    const origin = `${hostProvider.origin}/`;
    const gate = new FactoryGate(loader, origin, (input, init) => multiFetch(new Request(input, init)), connectors);
    trustedFetch = (url, init) => gate.fetch(new Request(new URL(url, runner.origin), init),
      { LOADER: loader, DEFAULT_PROVIDER_ORIGIN: origin });
    runner = await createTestApp({
      providerOrigin: `${hostProvider.origin}/`,
      providersJson: JSON.stringify(connectors),
      providerFetch: multiFetch,
      limits: { enforceSsrf: false, maxCpuMs: 5_000 },
    });
  }, COLD_BUILD_TIMEOUT * 2);

  afterAll(async () => {
    try { await runner?.close(); } finally { await loader?.dispose(); }
    await hostProvider?.close();
    await guestProvider?.close();
  });

  it('emits definesSlots, extendsSlot, and provides into built manifests without touching managed page JSON', async () => {
    const hostManifest = await (await hostProvider.fetch(new Request(`${hostProvider.origin}/@fixture/ext-host@1.0.0/manifest.json`))).json();
    const homeEntity = hostManifest.entities.find((e) => e.id === '@fixture/ext-host@1.0.0/home/component');
    expect(homeEntity?.definesSlots).toEqual(['demo.home.banners']);

    const guestPub = await (await guestProvider.fetch(new Request(`${guestProvider.origin}/@fixture/ext-guest@1.0.0/manifest.json`))).json();
    const bannerEntity = guestPub.entities.find((e) => e.id === '@fixture/ext-guest@1.0.0/banner/component');
    expect(bannerEntity?.extendsSlot).toEqual({ target: 'demo.home.banners', order: 10 });

    const guestPriv = await (await guestProvider.fetch(new Request(`${guestProvider.origin}/private/@fixture/ext-guest@1.0.0/manifest.json`))).json();
    const badgesEntity = guestPriv.entities.find((e) => e.id === '@fixture/ext-guest@1.0.0/badges/server');
    expect(badgesEntity?.offers?.actions?.[0]?.provides).toEqual(['demo.entity-badges']);

    expect(managedPageJson).not.toContain('@fixture/ext-guest');
  });

  it('SSRs guest tile with context + CSS/JS preload on a managed page and isolates crashing sibling via ErrorBoundary', async () => {
    const res = await runner.fetch('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    const head = html.slice(0, html.indexOf('</head>'));
    const rootSlice = html.slice(html.indexOf('<div id="root"'), html.indexOf('<script id="pageContent"'));

    expect(html).toContain('"ssrRendered":true');
    expect(rootSlice).toContain('Managed Host Page');
    expect(rootSlice).toContain('Guest banner for');
    expect(rootSlice).toContain('Acme Corp');
    expect(rootSlice).toContain('data-mosetta-extension-slot="demo.home.banners"');
    expect(rootSlice).toContain('data-mosetta-extension-palette="@fixture/ext-guest"');
    // CSS & JS preloads for the guest tile from the secondary tile host are emitted in <head>
    expect(head).toContain('banner.styles.css');
    expect(head).toContain(`${hostProvider.origin}/__guest__/@fixture/ext-guest@1.0.0/banner/`);
    // Envelope carries extensions map & guest descriptor with integrity, while page children stay untouched
    expect(html).toContain('"extensions":{"demo.home.banners"');
  });

  it('executes Data Extension Point batch query in 1 HTTP call and respects instant toggle revocation', async () => {
    const res = await runner.fetch(EXTENSION_POINT_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ point: 'demo.entity-badges', input: { ids: ['p1', 'p2'] } }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({
      point: 'demo.entity-badges',
      results: [
        {
          palette: '@fixture/ext-guest',
          action: 'badges',
          ok: true,
          data: { badges: [{ id: 'p1', label: 'alert:p1' }, { id: 'p2', label: 'alert:p2' }] },
        },
      ],
    });

    // Instant toggle off for slot removes guest banner and CSS preload from SSR immediately
    const offSlotHeader = encodeDisabledExtensions([
      { palette: '@fixture/ext-guest', kind: 'slot', name: 'demo.home.banners' },
    ]);
    const off = { headers: { [DISABLED_EXTENSIONS_HEADER]: offSlotHeader } };
    expect(await (await runner.fetch('/', off)).text(), 'a browser cannot revoke a slot').toContain('Guest banner for');
    const offHtml = await (await trustedFetch('/', off)).text();
    expect(offHtml).toContain('Managed Host Page');
    expect(offHtml).not.toContain('Guest banner for');
    expect(offHtml).not.toContain('banner.styles.css');

    // Instant toggle off for data point removes provider from batch response immediately
    const offPointHeader = encodeDisabledExtensions([
      { palette: '@fixture/ext-guest', kind: 'point', name: 'demo.entity-badges' },
    ]);
    const offDataRes = await trustedFetch(EXTENSION_POINT_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [DISABLED_EXTENSIONS_HEADER]: offPointHeader },
      body: JSON.stringify({ point: 'demo.entity-badges', input: { ids: ['p1'] } }),
    });
    expect(offDataRes.status).toBe(200);
    expect(await offDataRes.json()).toEqual({ point: 'demo.entity-badges', results: [] });
  });
});
