import { tileArtifactPath } from '@mosetta/core/naming';
import { expect, vi } from 'vitest';

const split = '@mosetta/experiments:pricing_split';
const geo = '@acme/geo-kit:eu_promo';
const second = '@acme/geo-kit:second';
const spoofed = { 'x-mosetta-variants': split + '=fake', 'x-mosetta-variants-preview': '1' };

function selector(pkg, version = '2.0.0') {
  return {
    id: pkg + '@' + version + '/Selector/server',
    dependencies: [],
    offers: { handlers: [], actions: [{ name: 'choose', provides: ['mosetta.variant.selector'], capabilities: [] }] },
  };
}

function route(pattern, variants, privatePage = false) {
  return { name: 'home', pattern, rev: 1, blob: 'pages/home/versions/1.json', variants, private: privatePage };
}

function harness(Gate, origin) {
  const calls = [];
  const renders = [];
  const stored = new Map();
  const cache = {
    async match(req) {
      const hit = stored.get(req.url);
      return hit && new Response(await hit.body, { headers: hit.headers });
    },
    async put(req, response) { if (req.url.includes('__mosetta_rev')) stored.set(req.url, { headers: response.headers, body: response.text() }); },
  };
  async function fetch(req) {
    if (req.method === 'POST') {
      const input = await req.json();
      calls.push({ path: new URL(req.url).pathname, ...input });
      const branches = { [split]: 'B', [geo]: 'eu', [second]: 'C' };
      const variants = Object.fromEntries(input.missingIds.map((id) => [id, {
        branch: branches[id], ttlSec: id === geo ? 30 : 300,
      }]));
      // An untrusted selector tries to write an extra assignment, visitor id and metadata.
      variants[input.missingIds.includes(split) ? geo : split] = { branch: 'poison', ttlSec: 300 };
      return Response.json({ variants, meta: { leak: true }, visitorId: 'stolen' });
    }
    const word = req.headers.get('x-mosetta-variants');
    renders.push({ word, preview: req.headers.get('x-mosetta-variants-preview'), cookie: req.headers.get('cookie') });
    return new Response(word, { headers: { 'content-type': 'text/html' } });
  }
  const loader = { get: () => ({ getEntrypoint: () => ({ fetch }) }) };
  const gate = new Gate(loader, origin, undefined, null, cache);
  const visit = (path, headers = {}, user, telemetry) => gate.fetch(
    new Request('https://shop.test' + path, { headers: { ...spoofed, ...headers } }),
    { VARIANT_SECRET: 'test-only', variantSubject: async () => user },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, telemetry,
  );
  return { calls, renders, stored, visit };
}

function cookieOf(res) {
  const cookie = res.headers.get('set-cookie');
  expect(cookie).toMatch(/^mz_seg=.*HttpOnly.*Secure/);
  return cookie.split(';')[0];
}

async function checkPublic(gate) {
  const { visit, calls, renders, stored } = gate;
  const first = await visit('/pricing?utm_source=abc');
  expect(first.status).toBe(200);
  const cookie = cookieOf(first);
  const etag = first.headers.get('etag');
  const expected = geo + '=eu,' + split + '=B';
  expect(await first.text()).toBe(expected);
  expect(first.headers.get('cache-control')).toBe('private, no-cache, no-transform');
  expect(calls).toHaveLength(2);
  expect(calls).toContainEqual(expect.objectContaining({ missingIds: [geo], path: expect.stringContaining('@acme/geo-kit@2.0.0/') }));
  expect(calls).toContainEqual(expect.objectContaining({ missingIds: [split], path: expect.stringContaining('@mosetta/experiments@2.0.0/') }));
  expect(calls[0].requestContext.url).toContain('utm_source=abc');
  expect(calls[0].visitorId).toMatch(/^[a-f0-9-]{36}$/);
  expect(calls[1].visitorId).toBe(calls[0].visitorId);
  expect(renders).toEqual([{ word: expected, preview: null, cookie: null }]);
  expect(stored.size).toBe(1);
  expect([...stored.values()][0].headers.has('set-cookie')).toBe(false);
  expect(decodeURIComponent([...stored.keys()][0])).toContain(expected);
  expect(etag).toBeTruthy();
  const hit = await visit('/pricing', { cookie });
  expect(await hit.text()).toBe(expected);
  expect(hit.headers.has('set-cookie')).toBe(false);
  expect((await visit('/pricing', { cookie, 'if-none-match': etag })).status).toBe(304);
  expect(calls).toHaveLength(2);
  expect(renders).toHaveLength(1);
  const qa = await visit('/pricing?__exp=' + split + '=A', { cookie, 'if-none-match': etag });
  expect(await qa.text()).toBe(geo + '=eu,' + split + '=A');
  expect(renders.at(-1).preview).toBe('1');
  expect(qa.headers.get('cache-control')).toBe('private, no-store');
  expect(qa.headers.has('set-cookie')).toBe(false);
  expect(stored.size).toBe(1);
  const later = Date.now() + 31_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  try {
    await visit('/pricing', { cookie });
    expect(calls).toHaveLength(3);
    expect(calls[2].missingIds).toEqual([geo]);
    expect(calls[2].visitorId).toBe(calls[0].visitorId);
  } finally { clock.mockRestore(); }
  await visit('/pricing', { cookie: cookie + 'a' });
  expect(calls).toHaveLength(5);
  expect(calls.at(-1).visitorId).not.toBe(calls[0].visitorId);
}

async function checkNavigation({ visit, calls, renders }) {
  const a = await visit('/start');
  const b = await visit('/next?__mosetta_doc=1', { cookie: cookieOf(a) });
  expect(await b.text()).toBe(geo + '=eu,' + second + '=C,' + split + '=B');
  expect(calls.map((entry) => entry.missingIds)).toEqual([[split], [geo, second]]);
  const cookie = cookieOf(b);
  await visit('/next?__mosetta_doc=1', { cookie });
  expect(calls).toHaveLength(2);
  expect(renders).toHaveLength(2);
  const first = await visit('/account', { cookie }, 'user-1');
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  expect(calls).toHaveLength(3);
  expect(calls.at(-1).requestContext.authenticated).toBe(true);
  await visit('/account', { cookie: cookieOf(first) }, 'user-1');
  expect(calls).toHaveLength(3);
  await visit('/account', { cookie: cookieOf(first) }, 'user-2');
  expect(calls).toHaveLength(4);
  expect(renders).toHaveLength(5);
  expect(renders.at(-1)).toEqual({ word: split + '=B', cookie: null, preview: null });
  const plain = await visit('/ordinary', { cookie });
  expect(plain.headers.has('set-cookie')).toBe(false);
  expect(renders.at(-1)).toEqual({ word: null, cookie: null, preview: null });
}

// The gate owns the only place that knows a visit's branches: it tags the request's trace with them
// and counts one exposure per experiment whenever a page document is actually shown.
async function checkTelemetry(harness) {
  const seen = [];
  const trace = {
    traceId: 'trace-1',
    enrich: (patch) => seen.push(['enrich', patch]),
    step: (name, stage, extra) => seen.push([name, stage, extra]),
  };
  const page = (path, headers = {}, user) => harness.visit(path, headers, user, { trace });
  const tagged = (word, preview = false) => ['enrich', {
    attrs: { experiments: JSON.stringify(word), ...(preview ? { experimentsPreview: true } : {}) },
  }];
  const exposures = (word, statusCode, preview = false) => Object.entries(word).map(([experiment, branch]) => ['exposure', 'route', {
    statusCode, attrs: { experiments: JSON.stringify(word), ...(preview ? { experimentsPreview: true } : {}), experiment, branch },
  }]);
  const pricing = { [geo]: 'eu', [split]: 'B' };

  const first = await page('/pricing');
  expect(seen).toEqual([tagged(pricing), ...exposures(pricing, 200), ['ssr.render', 'ssr', { statusCode: 200, level: 'info' }]]);
  seen.length = 0;
  const cookie = cookieOf(first);
  const etag = first.headers.get('etag');
  expect((await page('/pricing', { cookie })).status).toBe(200);
  expect(seen).toEqual([
    tagged(pricing), ['cache.hit', 'edge', { statusCode: 200 }], ...exposures(pricing, 200),
    ['ssr.render', 'ssr', { statusCode: 200, level: 'info' }],
  ]);
  seen.length = 0;
  expect((await page('/pricing', { cookie, 'if-none-match': etag })).status).toBe(304);
  expect(seen).toEqual([tagged(pricing), ['cache.hit', 'edge', { statusCode: 304 }], ...exposures(pricing, 304)]);
  seen.length = 0;
  const forced = { [geo]: 'eu', [split]: 'A' };
  await page('/pricing?__exp=' + split + '=A', { cookie });
  expect(seen).toEqual([tagged(forced, true), ...exposures(forced, 200, true), ['ssr.render', 'ssr', { statusCode: 200, level: 'info' }]]);
  seen.length = 0;
  const next = { [geo]: 'eu', [second]: 'C', [split]: 'B' };
  await page('/next?__mosetta_doc=1', { cookie });
  expect(seen).toEqual([tagged(next), ...exposures(next, 200), ['ssr.render', 'ssr', { statusCode: 200, level: 'info' }]]);
  seen.length = 0;
  await page('/ordinary', { cookie });
  expect(seen.filter(([name]) => name === 'enrich' || name === 'exposure')).toEqual([]);
}

export async function checkVariants(Gate, origin, state) {
  state.generation = 'variants';
  state.routes = [route('/pricing', [split, geo]), route('/start', [split]), route('/next', [split, second, geo]), route('/account', [split], true)];
  state.selectors = [selector('@acme/geo-kit'), selector('@acme/geo-kit', '1.0.0'), selector('@mosetta/experiments'), selector('idle')];
  try {
    const siblingPath = '/' + tileArtifactPath('x@1.0.0/hello/component');
    const before = state.hits[siblingPath] ?? 0;
    await checkPublic(harness(Gate, origin));
    expect(state.hits[siblingPath] ?? 0, 'unrequested public JS never enters the initial site isolate').toBe(before);
    await checkNavigation(harness(Gate, origin));
    await checkTelemetry(harness(Gate, origin));
  } finally {
    state.generation = null;
    state.routes = [];
    delete state.selectors;
  }
}
