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

async function release(client, subdomain, token) {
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
      throw new Error(`Palette ${endpoint} failed (HTTP ${response.status}): ${client.redact(response.text.slice(0, 900))}`);
    }
    return data;
  };
  const write = {};
  for (const file of files) {
    const name = `tiles/perfCatalog/${file}`;
    write[name] = await readFile(new URL(name, import.meta.url), 'utf8');
  }
  const { id } = await client.myAccount();
  if (!id || typeof id !== 'string') throw new Error('Missing fixture owner');
  const server = 'tiles/perfCatalog/perfCatalog.server.ts';
  write[server] = write[server].replace("'__LEASED_OWNER__'", () => JSON.stringify(id));
  const initial = await api('sources');
  const { snapshot } = await api('sources', { base: initial.snapshot ?? null, write });
  if (!snapshot) throw new Error('Palette sources missing snapshot');
  await api('check', { snapshot });
  await api('release', { snapshot });
}

async function publishCatalog(client, subdomain, token) {
  const mcp = client.createMcpCaller(token);
  const init = await mcp.initialize();
  if (init.isError) throw new Error(`MCP initialization failed: ${init.errorText}`);
  const call = async (name, args = {}) => {
    const result = await mcp.callTool(name, { site: subdomain, ...args });
    if (result.isError) throw new Error(`MCP ${name} failed: ${result.errorText}`);
    return result.parsed;
  };
  let reference;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await sleep(1000);
    const { blocks } = await call('list_blocks');
    reference = blocks?.find((block) => block.reference?.endsWith('/perfCatalog/component'))?.reference;
    if (reference) break;
  }
  if (!reference) throw new Error('Released perfCatalog component missing in list_blocks');
  const name = 'catalog';
  const { draftId, target, settingsIssues } = await call('create_page', {
    name, pattern: '/catalog?i={i}', scopeId: 'common',
    children: [{ id: 'products', reference, settings: {}, children: [] }],
  });
  if (!draftId || !target || settingsIssues?.length) throw new Error('Invalid catalog draft');
  await call('publish_page', { name, draftId, target, title: 'Catalog v1' });
  return reference.replace(/\/component$/, '/server');
}

export async function deployPalette({ client, site, token, marker }) {
  if (!['A', 'B'].includes(marker) || client.target.id !== 'stage-vps'
    || site.origin !== client.target.siteOrigin(site.subdomain)) throw new Error('Invalid catalog fixture target');
  await release(client, site.subdomain, token);
  const moduleId = await publishCatalog(client, site.subdomain, token);
  const invoke = async (action, input) => {
    const response = await client.request(`${site.origin}/api/server-action/${moduleId}/${action}`, {
      method: 'POST',
      headers: { origin: site.origin, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(input), timeoutMs: 10_000,
    });
    const json = jsonOf(response);
    const data = json?.output ?? json;
    const { status, serverTiming } = response;
    const ok = response.ok && data?.ok !== false && Number.isFinite(data?.dbMs);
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
