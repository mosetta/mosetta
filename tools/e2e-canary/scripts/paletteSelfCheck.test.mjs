import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseCliArgs,
  resolveStageDomain,
  runPaletteSelfCheck,
  STAGE_FLEET_PROJECTS,
  verifyProjectCatalog,
  verifyWorkbenchExtension,
  WELL_KNOWN_CATALOG_PATH,
} from './paletteSelfCheck.mjs';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

test('resolveStageDomain accepts only stage-cf and stage-vps and fails closed on prod', () => {
  assert.equal(resolveStageDomain('stage-vps'), 'mosetta.link');
  assert.equal(resolveStageDomain('stage-cf'), 'mosetta.dev');
  assert.throws(() => resolveStageDomain('prod'), /prod is disallowed/);
  assert.throws(() => resolveStageDomain('mosetta.org'), /Unsupported stage target/);
  assert.throws(() => resolveStageDomain(''), /Unsupported stage target/);
});

test('STAGE_FLEET_PROJECTS covers all 12 permanent staging projects', () => {
  const names = STAGE_FLEET_PROJECTS.map((p) => p.subdomain);
  assert.deepEqual(names, [
    'platform', 'docs', 'landing', 'assistant', 'editor', 'media',
    'telemetry', 'forge', 'experiments', 'ui-kit', 'blog-kit', 'i18n-kit',
  ]);
});

test('verifyProjectCatalog validates discovery, index, manifest, iconUrl and coverUrl', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    seen.push(`${init.method ?? 'GET'} ${href}`);
    if (href === `https://media.mosetta.link${WELL_KNOWN_CATALOG_PATH}`) {
      return jsonResponse({
        version: 1,
        project: 'media',
        origin: 'https://media.mosetta.link',
        catalog: 'https://code.mosetta.link/projects/media/',
        palettes: ['@mosetta/media-library'],
      });
    }
    if (href === 'https://code.mosetta.link/projects/media/index.json') {
      return jsonResponse({
        version: 1,
        palettes: {
          '@mosetta/media-library': {
            latest: '0.0.2',
            versions: ['0.0.1', '0.0.2'],
            icon: 'icon.abc.svg',
            cover: 'cover.def.svg',
          },
        },
      });
    }
    if (href.endsWith('/manifest.json') || href.endsWith('/icon.abc.svg') || href.endsWith('/cover.def.svg')) {
      return new Response(null, { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    }
    return new Response(null, { status: 404 });
  };

  const result = await verifyProjectCatalog({
    origin: 'https://media.mosetta.link',
    project: 'media',
    expectedPalette: '@mosetta/media-library',
    expectedVersion: '0.0.2',
    requireAssets: true,
    fetchImpl,
  });

  assert.equal(result.palettes.length, 1);
  assert.equal(result.palettes[0].latest, '0.0.2');
  assert.equal(result.palettes[0].assetsChecked.length, 2);
  assert.ok(seen.includes('HEAD https://code.mosetta.link/projects/media/@mosetta/media-library@0.0.2/icon.abc.svg'));
  assert.ok(seen.includes('HEAD https://code.mosetta.link/projects/media/@mosetta/media-library@0.0.2/cover.def.svg'));
});

test('verifyProjectCatalog fails when iconUrl returns 404 or required assets are missing', async () => {
  const makeFetch = (iconStatus, includeCover = true) => async (url) => {
    const href = String(url);
    if (href.endsWith(WELL_KNOWN_CATALOG_PATH)) {
      return jsonResponse({
        version: 1,
        project: 'media',
        origin: 'https://media.mosetta.link',
        catalog: 'https://code.mosetta.link/projects/media/',
        palettes: ['@mosetta/media-library'],
      });
    }
    if (href.endsWith('/index.json')) {
      return jsonResponse({
        version: 1,
        palettes: {
          '@mosetta/media-library': {
            latest: '0.0.2',
            versions: ['0.0.2'],
            icon: 'icon.svg',
            ...(includeCover ? { cover: 'cover.svg' } : {}),
          },
        },
      });
    }
    if (href.endsWith('/manifest.json')) return new Response(null, { status: 200 });
    if (href.endsWith('/icon.svg')) return new Response(null, { status: iconStatus });
    if (href.endsWith('/cover.svg')) return new Response(null, { status: 200 });
    return new Response(null, { status: 404 });
  };

  await assert.rejects(
    verifyProjectCatalog({
      origin: 'https://media.mosetta.link',
      project: 'media',
      expectedPalette: '@mosetta/media-library',
      requireAssets: true,
      fetchImpl: makeFetch(404, true),
    }),
    /iconUrl returned HTTP 404/,
  );

  await assert.rejects(
    verifyProjectCatalog({
      origin: 'https://media.mosetta.link',
      project: 'media',
      expectedPalette: '@mosetta/media-library',
      requireAssets: true,
      fetchImpl: makeFetch(200, false),
    }),
    /missing required coverUrl\/cover/,
  );
});

test('verifyWorkbenchExtension skips authenticated check cleanly when E2E_SIGN_IN_SECRET is absent', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === 'https://docs.mosetta.link/__mosetta__/project') {
      return jsonResponse({ pages: [{ pattern: '/workbench/media' }] });
    }
    return new Response(null, { status: 404 });
  };
  const result = await verifyWorkbenchExtension({
    target: 'stage-vps',
    site: 'docs',
    route: '/workbench/media',
    navTestId: 'workbench-nav-media',
    secret: '',
    fetchImpl,
  });
  assert.equal(result.routeRegistered, true);
  assert.equal(result.authChecked, false);
  assert.match(result.skippedReason, /E2E_SIGN_IN_SECRET/);
});

test('verifyWorkbenchExtension signs in, bounces SSO and catches missing extension marker', async () => {
  const makeFetch = (includeExtension) => async (url, init = {}) => {
    const href = String(url);
    if (href === 'https://docs.mosetta.link/__mosetta__/project') {
      return jsonResponse({ pages: [{ pattern: '/workbench/media' }] });
    }
    if (href === 'https://auth.mosetta.link/e2e/sign-in') {
      assert.equal(init.headers.authorization, 'Bearer test-secret-token-value');
      return jsonResponse({ ok: true }, 200, { 'set-cookie': '__Host-mosetta-session=authcookie; Path=/; HttpOnly' });
    }
    if (href.startsWith('https://docs.mosetta.link/__mosetta__/identity/start')) {
      return new Response(null, { status: 302, headers: { location: 'https://auth.mosetta.link/authorize?state=1' } });
    }
    if (href.startsWith('https://auth.mosetta.link/authorize')) {
      assert.match(init.headers.cookie ?? '', /__Host-mosetta-session=authcookie/);
      return new Response(null, { status: 302, headers: { location: 'https://docs.mosetta.link/__mosetta__/identity/callback?code=ok' } });
    }
    if (href.startsWith('https://docs.mosetta.link/__mosetta__/identity/callback')) {
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://docs.mosetta.link/workbench',
          'set-cookie': '__Host-mosetta-session=sitecookie; Path=/; HttpOnly',
        },
      });
    }
    if (href === 'https://docs.mosetta.link/workbench') {
      assert.match(init.headers.cookie ?? '', /__Host-mosetta-session=sitecookie/);
      const html = includeExtension ? '<html>@mosetta/media-library@0.0.2/mediaLink</html>' : '<html>workbench without media</html>';
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (href === 'https://docs.mosetta.link/workbench/media') {
      return new Response('<html><div data-test-id="media-library"></div></html>', { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const ok = await verifyWorkbenchExtension({
    target: 'stage-vps',
    site: 'docs',
    route: '/workbench/media',
    navTestId: 'workbench-nav-media',
    extensionMarker: 'mediaLink',
    secret: 'test-secret-token-value',
    fetchImpl: makeFetch(true),
  });
  assert.equal(ok.authChecked, true);

  await assert.rejects(
    verifyWorkbenchExtension({
      target: 'stage-vps',
      site: 'docs',
      route: '/workbench/media',
      navTestId: 'workbench-nav-media',
      extensionMarker: 'mediaLink',
      secret: 'test-secret-token-value',
      fetchImpl: makeFetch(false),
    }),
    /did not include expected extension markers/,
  );
});

test('runPaletteSelfCheck and parseCliArgs wire end-to-end without leaking secrets', async () => {
  const logs = [];
  const opts = parseCliArgs([
    '--stage', 'stage-vps',
    '--project', 'telemetry',
    '--palette', '@mosetta/telemetry',
    '--version', '0.1.6',
    '--require-assets',
    '--workbench-site', 'docs',
    '--workbench-route', '/workbench/telemetry',
    '--workbench-nav', 'workbench-nav-telemetry',
    '--workbench-extension', 'telemetryLink',
  ]);
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href === 'https://telemetry.mosetta.link/') return new Response('<html><h1>Telemetry</h1></html>', { status: 200 });
    if (href === `https://telemetry.mosetta.link${WELL_KNOWN_CATALOG_PATH}`) {
      return jsonResponse({ version: 1, project: 'telemetry', origin: 'https://telemetry.mosetta.link', catalog: 'https://code.mosetta.link/projects/telemetry/', palettes: ['@mosetta/telemetry'] });
    }
    if (href === 'https://code.mosetta.link/projects/telemetry/index.json') {
      return jsonResponse({ version: 1, palettes: { '@mosetta/telemetry': { latest: '0.1.6', versions: ['0.1.6'], icon: 'i.svg', cover: 'c.svg' } } });
    }
    if (href.includes('@mosetta/telemetry@0.1.6/')) return new Response(null, { status: 200 });
    if (href === 'https://docs.mosetta.link/__mosetta__/project') return jsonResponse({ pages: [{ pattern: '/workbench/telemetry' }] });
    return new Response(null, { status: 404 });
  };
  const result = await runPaletteSelfCheck(opts, { env: {}, fetchImpl, log: (line) => logs.push(line) });
  assert.equal(result.workbench.authChecked, false);
  assert.equal(logs.length, 3);
});
