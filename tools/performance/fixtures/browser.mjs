import { createRequire } from 'node:module';

const canaryRequire = createRequire(new URL('../../e2e-canary/package.json', import.meta.url));

async function openPage(browser, origin, hosts, cookie) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1440, height: 960 },
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const allowed = url.protocol === 'https:' && hosts.includes(url.host) && !url.username && !url.password;
    return allowed ? route.continue() : route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', socket => socket.close());
  if (cookie) {
    await context.addCookies([{
      name: '__Host-mosetta-session', value: cookie, url: origin + '/',
      httpOnly: true, secure: true, sameSite: 'Lax',
    }]);
  }
  return context.newPage();
}

async function visible(page, url, selector, text) {
  const start = performance.now();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  if (response?.status() !== 200 || response.url() !== url) throw new Error('Unexpected page response');
  const element = page.locator(selector, text ? { hasText: text } : {});
  await element.waitFor({ state: 'visible', timeout: 30_000 });
  return { elapsed: Math.round(performance.now() - start), response };
}

/** A separate Chromium probe. The user-facing measurements never enter HTTP histograms. */
export async function browserCheck({ client, marker, origin, path }) {
  if (!['A', 'B'].includes(marker) || path !== '/catalog'
    || !/^https:\/\/stress-perf-[ab]-[0-9a-f]{10}\.mosetta\.link$/.test(origin)
    || !origin.startsWith('https://stress-perf-' + marker.toLowerCase() + '-')) {
    throw new Error('Expected a temporary VPS performance project');
  }
  const cookie = /(?:^|; )__Host-mosetta-session=([^;]+)/.exec(client.jar.headerFor(origin))?.[1];
  if (!cookie) throw new Error('Missing Workbench project session');
  const hosts = [new URL(origin).host, 'code.mosetta.link', 'cdn.mosetta.link'];
  const { chromium } = canaryRequire('@playwright/test');
  const browser = await chromium.launch({
    // Keep redirect hops inside the same allowlist even when Chromium follows them internally.
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, ' + hosts.map(host => 'EXCLUDE ' + host).join(', ')],
  });
  let step = 'catalog';
  try {
    const visitor = await openPage(browser, origin, hosts);
    const heading = 'Catalog-' + marker;
    const catalog = await visible(visitor, origin + path, 'h1', heading);
    step = 'SSR catalog content';
    const html = await catalog.response.text();
    const products = html.match(/<li\b[^>]*\bdata-product="\d+"/g) ?? [];
    if (!html.includes('"ssrRendered":true') || !html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i)?.[0].includes(heading)
      || products.length !== 20 || !products[0].endsWith('data-product="1"')) {
      throw new Error('Missing server-rendered catalog data');
    }
    await visitor.locator('li[data-product="1"]').waitFor({ state: 'visible', timeout: 10_000 });
    await visitor.context().close();

    step = 'Workbench catalog row';
    const owner = await openPage(browser, origin, hosts, cookie);
    const pages = await visible(owner, origin + '/workbench/pages', '[data-test-id="pages-route"][data-page="catalog"]');
    return { ok: true, marker, catalogVisibleMs: catalog.elapsed, workbenchVisibleMs: pages.elapsed };
  } catch {
    // Playwright diagnostics can include auth URLs or session state.
    throw new Error('Project ' + marker + ' browser check failed at ' + step);
  } finally {
    await browser.close();
  }
}
