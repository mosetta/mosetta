import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const path = '/catalog';
const files = ['perfCatalogCommon.ts', 'perfCatalog.component.tsx', 'perfCatalog.server.ts'];

function jsonOf(response) {
  try {
    return JSON.parse(response.text);
  } catch {
    return null;
  }
}

// The release endpoint may commit package.json and a generated lock before
// returning the publish result. Never adopt a different writer's source tree.
function verifySettlement(head, snapshot, expected, version) {
  if (head.snapshot === snapshot) return;
  if (head.base !== snapshot || !head.files || !Number.isSafeInteger(head.snapshot)) {
    throw new Error('Palette release moved to unrelated snapshot');
  }
  const packageText = JSON.stringify({ ...JSON.parse(expected['package.json']), version }, null, 2) + '\n';
  for (const name of new Set([...Object.keys(expected), ...Object.keys(head.files)])) {
    if (name === 'pnpm-lock.yaml' && typeof head.files[name] === 'string') continue;
    if (head.files[name] !== (name === 'package.json' ? packageText : expected[name])) {
      throw new Error('Palette sources changed during release');
    }
  }
}

async function release(client, subdomain, token, matrix, marker, editorVersion) {
  const base = `${client.target.apiOrigin}/v1/palettes/${encodeURIComponent(subdomain)}`;
  const api = async (endpoint, body) => {
    const response = await client.request(`${base}/${endpoint}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      useJar: false,
      timeoutMs: 180_000,
    });
    const data = jsonOf(response);
    if (!response.ok || !data || data.ok === false) {
      if (endpoint === 'release' && (response.status === 0 ||
          (response.status === 409 && data?.error?.code === 'BASE_MOVED'))) return null;
      const phase = ['install', 'build', 'typecheck'].includes(data?.stage) ? data.stage : 'request';
      console.error('Palette validation failed', endpoint, response.status, phase);
      throw new Error('Palette ' + endpoint + ' failed (HTTP ' + response.status + ')');
    }
    return data;
  };
  const write = {};
  for (const file of files) {
    const name = `tiles/perfCatalog/${file}`;
    write[name] = await readFile(new URL(name, import.meta.url), 'utf8');
  }
  if (matrix) {
    for (const file of ['perfSimple.component.tsx', 'perfSimple.server.ts']) {
      const name = `tiles/perfSimple/${file}`;
      write[name] = (await readFile(new URL(name, import.meta.url), 'utf8')).replace('__MARKER__', marker);
    }
  }
  const { id } = await client.myAccount();
  if (!id || typeof id !== 'string') throw new Error('Missing fixture owner');
  const server = 'tiles/perfCatalog/perfCatalog.server.ts';
  write[server] = write[server].replace("'__LEASED_OWNER__'", () => JSON.stringify(id));
  const initial = await api('sources');
  // A fresh palette can still inherit 0.0.63 from the framework template.
  // Pin only this leased palette, using the server-side editor release of this target.
  const pkg = JSON.parse(initial.files['package.json']);
  if (pkg.dependencies?.['@mosetta/server-action'] === '0.0.63') {
    const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(editorVersion);
    if (!version || (+version[1] === 0 && +version[2] === 0 && +version[3] < 64)) {
      throw new Error('Missing capability-aware stage release');
    }
    pkg.dependencies['@mosetta/server-action'] = editorVersion;
    write['package.json'] = JSON.stringify(pkg, null, 2) + '\n';
  }
  let { snapshot } = await api('sources', { base: initial.snapshot ?? null, write });
  if (!snapshot) throw new Error('Palette sources missing snapshot');
  await api('check', { snapshot });
  const expected = { ...initial.files, ...write };
  const { nextVersion } = await api('released');
  if (!nextVersion) throw new Error('Missing next palette version');
  const distribution = subdomain + '@' + nextVersion + '/__palette__/distribution';
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await api('release', { snapshot });
    if (result) {
      if (result.version !== nextVersion) throw new Error('Unexpected palette release version');
      return nextVersion;
    }
    await sleep(250 * (attempt + 1));
    const head = await api('sources');
    verifySettlement(head, snapshot, expected, nextVersion);
    const registry = await api('released');
    if (registry.released.includes(distribution)) return nextVersion;
    if (registry.nextVersion !== nextVersion) throw new Error('Palette release version changed');
    if (attempt === 2) break;
    if (head.snapshot !== snapshot) await api('check', { snapshot: head.snapshot });
    snapshot = head.snapshot;
  }
  throw new Error('Could not confirm palette release');
}

async function publishCatalog(client, subdomain, token, matrix, version) {
  const mcp = client.createMcpCaller(token);
  const init = await mcp.initialize();
  if (init.isError) throw new Error(`MCP initialization failed: ${init.errorText}`);
  const call = async (name, args = {}) => {
    const result = await mcp.callTool(name, { site: subdomain, ...args });
    if (result.isError) throw new Error(`MCP ${name} failed: ${result.errorText}`);
    return result.parsed;
  };
  let catalog;
  let simple;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await sleep(1000);
    const { blocks } = await call('list_blocks');
    const reference = tile => blocks?.find(block => block.reference === subdomain + '@' + version + '/' + tile + '/component')?.reference;
    catalog = reference('perfCatalog');
    simple = reference('perfSimple');
    if (catalog && (!matrix || simple)) break;
  }
  if (!catalog || (matrix && !simple)) throw new Error('Missing released performance component');
  const publish = async (name, reference, id) => {
    const { draftId, target, settingsIssues } = await call('create_page', {
      name, pattern: '/' + name + '?i={i}', scopeId: 'common',
      ...(matrix ? { preset: false } : {}),
      children: [{ id, reference, settings: {}, children: [] }],
    });
    if (!draftId || !target || settingsIssues?.length) throw new Error('Invalid performance draft');
    await call('publish_page', { name, draftId, target, title: name + ' v1' });
    return reference.replace(/\/component$/, '/server');
  };
  const moduleId = await publish('catalog', catalog, 'products');
  const simpleId = matrix ? await publish('simple', simple, 'sample') : null;
  return { moduleId, simpleId };
}

export async function deployPalette({ client, site, token, marker, matrix = false, editorVersion }) {
  if (typeof marker !== 'string' || !(matrix ? /^[A-J]$/ : /^[AB]$/).test(marker) || client.target.id !== 'stage-vps'
    || site.origin !== client.target.siteOrigin(site.subdomain)) throw new Error('Invalid catalog fixture target');
  const version = await release(client, site.subdomain, token, matrix, marker, editorVersion);
  const { moduleId, simpleId } = await publishCatalog(client, site.subdomain, token, matrix, version);
  const invoke = async (action, input, module = moduleId) => {
    const response = await client.request(`${site.origin}/api/server-action/${module}/${action}`, {
      method: 'POST',
      headers: { origin: site.origin, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(input), timeoutMs: 10_000,
    });
    const json = jsonOf(response);
    const data = json?.output ?? json;
    const { status, serverTiming } = response;
    const ok = response.ok && data?.ok !== false && (action === 'noOp' || Number.isFinite(data?.dbMs));
    const workerBusy = status === 503 && response.text.includes('Worker capacity unavailable');
    return { data, metrics: { ok, status, serverTiming, httpMs: [response.durationMs], dbMs: data?.dbMs, workerBusy } };
  };

  const seed = await invoke('catalogOrder', { op: 'seed', marker, i: 0, hot: false });
  if (!seed.metrics.ok || seed.data?.ok !== true) {
    throw new Error(`Catalog seed failed (HTTP ${seed.metrics.status}, ${seed.data?.code ?? seed.data?.error?.code ?? 'invalid result'})`);
  }

  const valid = (row, id) => row?.catalog === `Catalog-${marker}` && row.price === 100 + id * 17 % 10000
    && row.stock >= 0 && row.sold > 0 && row.stock + row.sold === 1_000_000;
  return {
    path,
    moduleId,
    ...(matrix ? matrixOperations(client, site.origin, marker, simpleId, invoke) : {}),
    async read(i) {
      const { data, metrics } = await invoke('listCatalog', { i });
      const ok = metrics.ok && Array.isArray(data.products) && data.products.length === 20
        && data.products.every((row, index) => {
          const id = 1 + i % 32 + index * 32;
          return row?.id === id && row.name === `Item-${marker}-${id}` && valid(row, id);
        });
      return { ...metrics, ok };
    },
    async write(i, { hot = false } = {}) {
      const input = { i, marker, hot };
      const order = await invoke('catalogOrder', { ...input, op: 'order' });
      if (!order.metrics.ok || order.data.ok !== true) return { ...order.metrics, ok: false, requests: 1 };
      const { data, metrics } = await invoke('catalogOrder', { ...input, op: 'receipt' });
      const first = hot ? 1 : 1 + i % 4096;
      const ok = metrics.ok && data.ok === true && Array.isArray(data.lines) && data.lines.length === 2
        && data.lines.every((row, index) => {
          const id = index === 0 ? first : first % 4096 + 1;
          return row?.product === id && row.qty === index + 1 && valid(row, id);
        });
      return {
        ok, status: metrics.status, requests: 2, workerBusy: metrics.workerBusy,
        httpMs: [...order.metrics.httpMs, ...metrics.httpMs],
        serverTiming: [order.metrics.serverTiming, metrics.serverTiming].filter(Boolean).join(', '),
        dbMs: metrics.dbMs == null ? undefined : order.metrics.dbMs + metrics.dbMs,
      };
    },
  };
}

function matrixOperations(client, origin, marker, simpleId, invoke) {
  async function html(route, i, cached = false) {
    const suffix = cached ? '' : '?i=' + i;
    const { status, serverTiming, text, headers } = await client.request(origin + route + suffix, {
      useJar: !cached, headers: { accept: 'text/html' }, timeoutMs: 10_000,
    });
    // RT stores the origin headers alongside cached HTML. A replayed render
    // duration belongs to the original request. Legacy reports only phase timings.
    const edgeCache = headers?.get('x-mosetta-edge-cache');
    const rendered = /(?:^|,\s*)render;dur=/.test(serverTiming);
    const hit = edgeCache ? edgeCache === 'HIT' : !rendered && /(?:^|,\s*)cache;dur=/.test(serverTiming);
    const valid = route === path
      ? text.includes('<h1>Catalog-' + marker + '</h1>') && text.includes('data-request="' + i + '"')
        && text.includes('data-product="' + (1 + i % 32) + '"') && !text.includes('data-catalog-error=')
      : text.includes('<h1>Simple-' + marker + '-' + (cached ? 'cached' : i) + '</h1>');
    const ok = status === 200 && text.includes('"ssrRendered":true') && valid && (cached ? hit : rendered && !hit);
    const limited = status === 429 || text.includes('data-catalog-error="quota"');
    const workerBusy = text.includes('Worker capacity unavailable') || text.includes('data-catalog-error="busy"');
    return { status, ok, limited, workerBusy, serverTiming: edgeCache === 'HIT' ? '' : serverTiming };
  }

  return {
    async noOp(i) {
      const { data, metrics } = await invoke('noOp', { i }, simpleId);
      return { ...metrics, ok: metrics.ok && data?.i === i };
    },
    async point(i) {
      const { data, metrics } = await invoke('point', { i }, simpleId);
      const id = 1 + i % 4096;
      const row = data?.product;
      const ok = metrics.ok && row?.id === id && row.price === 100 + id * 17 % 10000
        && row.name === 'Item-' + marker + '-' + id;
      return { ...metrics, ok };
    },
    simple: i => html('/simple', i),
    cached: i => html('/simple', i, true),
    ssr: i => html(path, i),
  };
}
