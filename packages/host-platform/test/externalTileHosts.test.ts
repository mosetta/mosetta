import { describe, expect, it } from 'vitest';
import { entityArtifactPath } from '@mosetta/core/naming';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { ConnectorHandle } from '@mosetta/stores';
import { MemoryRegistry } from '@mosetta/tenancy';
import type { IExternalTileHostRecord } from '@mosetta/tenancy';
import { ExternalTileHostPolicy } from '../src/palettes';
import { ExternalCatalog } from '../src/palettes/externalCatalog';
import { externalCatalogFetch, serveExternalCode } from '../src/palettes/externalCodeStore';
import { EXTERNAL_TILE_HOSTS_PATH, handleExternalTileHosts, palettesKeyOf, providersFor } from '../src/platform';
import type { IExternalTileHostsHere } from '../src/platform';

const SITE = 'https://site.test';
const BASE = 'https://cdn.example.test/release/';
const PRIMARY = 'https://primary.test/';
const PALETTE = '@acme/demo';
const editor = { manage: true, owner: false, publish: true };
const owner = { manage: true, owner: true, publish: true };
const missing = () => new Response(null, { status: 404 });
const index = (palette: string, version: string) => ({ version: 1, palettes: { [palette]: { latest: version, versions: [version] } } });

async function sri(body: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
  return `sha256-${btoa(String.fromCharCode(...digest))}`;
}

async function fixture() {
  const registry = new MemoryRegistry();
  const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
  const created = await registry.create({ subdomain: 'site1', owner: { id: user.id }, newcomerLimit: 5 });
  if (!created.ok) throw new Error('expected project');
  const projectId = created.project.id;
  const template = [
    { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${PRIMARY}public/` } },
    { name: 'private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${PRIMARY}private/` } },
    { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://store.test/', bucket: 'content' } },
  ];
  const objects = new Map<string, Uint8Array>();
  const catalogObjects = new Map<string, string>();
  let online = true;
  let reviewed = false;
  let catalogFetches = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.startsWith(BASE)) {
      catalogFetches++;
      expect(request.redirect).toBe('manual');
      if (!online) throw new Error('catalog unavailable');
      const object = catalogObjects.get(request.url.slice(BASE.length));
      return object === undefined ? missing() : new Response(object);
    }
    if (request.url.startsWith('https://store.test/')) {
      if (request.method === 'PUT') {
        if (objects.has(request.url)) return new Response(null, { status: 412 });
        objects.set(request.url, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      const object = objects.get(request.url);
      return object ? new Response(object.slice().buffer) : missing();
    }
    if (request.url === `${PRIMARY}public/index.json` || request.url === `${PRIMARY}private/index.json`) {
      return Response.json(index('builtin', '1.0.0'));
    }
    if (request.url === `${PRIMARY}private/builtin@1.0.0/manifest.json`) {
      return Response.json({ version: 1, pkg: 'builtin', release: '1.0.0', entities: [{
        id: 'builtin@1.0.0/door/server', offers: { handlers: [], actions: [{ name: 'open', capabilities: [], input: {} }] },
      }] });
    }
    return missing();
  };
  const store = new ConnectorHandle({
    name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://store.test/', bucket: 'content' },
  }, fetchImpl);
  const here: IExternalTileHostsHere = {
    list: () => registry.externalTileHosts.list(projectId),
    add: (input) => registry.externalTileHosts.add(projectId, input),
    update: (id, patch) => registry.externalTileHosts.update(projectId, id, patch),
    remove: (id) => registry.externalTileHosts.remove(projectId, id),
    consented: () => reviewed,
    store, fetchImpl, trustedBases: new Set([BASE]),
  };
  function call(method: string, body?: unknown, actor = editor) {
    return handleExternalTileHosts(new Request(`${SITE}${EXTERNAL_TILE_HOSTS_PATH}`, {
      method, ...(body ? { body: JSON.stringify(body) } : {}),
    }), here, actor);
  }
  async function seed(version = '1.0.0') {
    const component = `${PALETTE}@${version}/hello/component`;
    const server = `${PALETTE}@${version}/hello/server`;
    const artifact = entityArtifactPath(component)!;
    const js = `/* public ${version} */`;
    const serverJs = `/* server ${version} */`;
    catalogObjects.set('index.json', JSON.stringify(index(PALETTE, version)));
    catalogObjects.set(`${PALETTE}@${version}/manifest.json`, JSON.stringify({
      version: 1, pkg: PALETTE, release: version, entities: [{ id: component, integrity: await sri(js) }],
    }));
    catalogObjects.set(`private/${PALETTE}@${version}/manifest.json`, JSON.stringify({
      version: 1, pkg: PALETTE, release: version, entities: [{ id: server, integrity: await sri(serverJs), offers: {
        actions: [{ name: 'read', capabilities: ['content.read'] }, { name: 'legacy' }], handlers: [],
      } }],
    }));
    catalogObjects.set(artifact, js);
    catalogObjects.set(`private/${entityArtifactPath(server)}`, serverJs);
    return { artifact, js, server };
  }
  const current = async () => (await registry.byId(projectId))!;
  const select = (version = '1.0.0') => ({ url: BASE, palette: PALETTE, version });
  const inspect = async (version?: string) => {
    const preview = await call('POST', { operation: 'inspect', ...select(version) });
    expect(preview.status).toBe(200);
    return preview.json() as Promise<{ integrity: string; tiles: unknown[]; actions: unknown[] }>;
  };
  return {
    call, seed, current, store, select, inspect, template, catalogObjects, fetchImpl,
    count: () => catalogFetches, setReviewed: () => {
      reviewed = true;
    },
    offline: () => {
      online = false;
    },
  };
}

describe('external releases', () => {
  it('calls the Worker fetch with the global receiver and manual redirects', async () => {
    function fetchImpl(this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
      expect(this).toBe(globalThis);
      expect(new Request(input).url).toBe(`${BASE}index.json`);
      expect(init?.redirect).toBe('manual');
      return Promise.resolve(Response.json(index(PALETTE, '1.0.0')));
    }
    const catalog = new ExternalCatalog(fetchImpl, new Set([BASE]));
    expect(await catalog.index(BASE)).toMatchObject({ palettes: { [PALETTE]: { latest: '1.0.0' } } });
  });

  it('rejects private and malformed catalog URLs including trailing-dot, IPv6 link-local/NAT64, and CGNAT bypasses (PM-0131)', () => {
    expect(ExternalTileHostPolicy.normalizeUrl(`${BASE}index.json?ignored=1`)).toEqual({ ok: true, url: BASE });
    expect(ExternalTileHostPolicy.normalizeUrl('https://100.63.255.255/').ok).toBe(true);
    expect(ExternalTileHostPolicy.normalizeUrl('https://100.128.0.1/').ok).toBe(true);
    expect(ExternalTileHostPolicy.normalizeUrl('https://[2001:4860:4860::8888]/').ok).toBe(true);
    for (const bad of [
      '', 'not-a-url', 'http://cdn.test/', 'https://user:pass@cdn.test/', 'https://127.0.0.1/',
      'https://169.254.169.254/latest/', 'https://[::1]/', 'https://sqld/', 'https://garage.internal/',
      // Trailing-dot FQDN SSRF bypasses
      'https://localhost./', 'https://localhost../', 'https://metadata.google.internal./',
      'https://sqld.internal./', 'https://service.local./', 'https://host.docker.internal./',
      'https://foo.localhost./', 'https://sqld./', 'https://127.0.0.1./', 'https://./',
      // IPv6 fe80::/10 link-local, ULA, NAT64 64:ff9b::/96, IPv4-mapped
      'https://[fe80::1]/', 'https://[fe81::1]/', 'https://[fea0::1]/', 'https://[febf::1]/',
      'https://[fc00::1]/', 'https://[fd12::1]/', 'https://[64:ff9b::1]/', 'https://[64:ff9b::127.0.0.1]/',
      'https://[::ffff:127.0.0.1]/',
      // IPv4 CGNAT 100.64.0.0/10
      'https://100.64.0.1/', 'https://100.100.0.1/', 'https://100.127.255.254/',
    ]) {
      expect(ExternalTileHostPolicy.normalizeUrl(bad).ok, bad).toBe(false);
    }
  });

  it('rejects /private/ path segments in ExternalCatalog.normalize (PM-0129)', () => {
    const catalog = new ExternalCatalog(fetch, new Set([BASE]));
    expect(catalog.normalize(`${BASE}my-private-kit/`)).toBe(`${BASE}my-private-kit/`);
    for (const bad of [`${BASE}private/`, `${BASE}PRIVATE/`, `${BASE}private/index.json`, `${BASE}nested/private/sub/`]) {
      expect(() => catalog.normalize(bad), bad).toThrow(/private/i);
    }
  });

  it('hardens probeCatalog with manual redirects, timeout signal, bounded reads, and body cancellation (PM-0131)', async () => {
    let seenInit: RequestInit | undefined;
    const valid = await ExternalTileHostPolicy.probeCatalog(BASE, (_input, init) => {
      seenInit = init;
      return Promise.resolve(Response.json(index(PALETTE, '1.0.0')));
    });
    expect(valid).toEqual({ ok: true, tileCount: 1 });
    expect(seenInit?.redirect).toBe('manual');
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);

    // 3xx redirect rejected and response body cancelled
    let redirectCancelled = false;
    const redirectRes = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirecting'));
      },
      cancel() {
        redirectCancelled = true;
      },
    }), { status: 302, headers: { location: 'http://169.254.169.254/latest/' } });
    const redirected = await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.resolve(redirectRes));
    expect(redirected.ok).toBe(false);
    expect(redirectCancelled).toBe(true);

    // Non-OK status rejected and response body cancelled
    let errorCancelled = false;
    const errorRes = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('server error'));
      },
      cancel() {
        errorCancelled = true;
      },
    }), { status: 500 });
    const errored = await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.resolve(errorRes));
    expect(errored.ok).toBe(false);
    expect(errorCancelled).toBe(true);

    // Timeout / aborted fetch rejected cleanly
    const timedOut = await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    expect(timedOut).toEqual({ ok: false, message: expect.stringContaining('timed out') });

    // Oversized body (> 2 MiB) rejected and stream cancelled early
    let chunksServed = 0;
    let streamCancelled = false;
    const hugeRes = new Response(new ReadableStream({
      pull(controller) {
        chunksServed++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        streamCancelled = true;
      },
    }), { status: 200 });
    const oversized = await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.resolve(hugeRes));
    expect(oversized.ok).toBe(false);
    expect(streamCancelled).toBe(true);
    expect(chunksServed).toBeLessThanOrEqual(4);

    // Invalid JSON and invalid index schema rejected cleanly
    expect((await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.resolve(new Response('not-json')))).ok).toBe(false);
    expect((await ExternalTileHostPolicy.probeCatalog(BASE, () => Promise.resolve(Response.json({ version: 2 })))).ok).toBe(false);
  });

  it('pins inspected bytes, lets an editor connect, and requires separate owner consent for server actions', async () => {
    const f = await fixture();
    const built = await f.seed();
    expect((await f.call('POST', { operation: 'catalog', url: BASE }, { manage: false, owner: false, publish: false })).status).toBe(403);
    expect((await f.call('POST', { operation: 'catalog', url: 'https://outside.example/release/' })).status).toBe(422);
    const inspected = await f.inspect();
    expect(inspected.tiles).toHaveLength(1);
    expect(inspected.actions).toEqual([{ moduleId: built.server, name: 'read', required: ['content.read'], optional: [] }]);
    const input = { ...f.select(), integrity: inspected.integrity };
    expect((await f.call('POST', { ...input, integrity: 'stale' })).status).toBe(409);
    expect((await f.call('POST', { ...input, allowServerActions: true }, owner)).status).toBe(400);
    f.catalogObjects.set(built.artifact, 'tampered');
    expect((await f.call('POST', input)).status).toBe(422);
    f.catalogObjects.set(built.artifact, built.js);
    const installed = await f.call('POST', input);
    expect(installed.status, await installed.clone().text()).toBe(201);
    const { host } = await installed.json() as { host: IExternalTileHostRecord };
    expect(host.pin).toMatchObject({ integrity: inspected.integrity, version: '1.0.0', palette: PALETTE });
    const patch = { id: host.id, allowServerActions: true };
    expect((await f.call('PATCH', patch)).status).toBe(403);
    expect((await f.call('PATCH', patch, owner)).status).toBe(409);
    f.setReviewed();
    expect((await f.call('PATCH', patch, owner)).status).toBe(200);

    f.offline();
    const count = f.count();
    const project = await f.current();
    const providers = providersFor(f.template, project, SITE);
    expect(palettesKeyOf(project)).toContain(host.pin?.integrity);
    const pub = providers.find((p) => p.source === `ext/${host.id}` && p.store === 'public-code')?.connector;
    expect(pub?.transport).toBe('web');
    if (pub?.transport !== 'web') throw new Error('expected external public source');
    const wrapped = externalCatalogFetch({ project, publicOrigin: SITE, store: f.store, fetch: f.fetchImpl });
    const browserAsset = new Request(`${pub.url}${built.artifact}`);
    expect((await wrapped(browserAsset)).status).toBe(404);
    expect(await (await serveExternalCode(browserAsset, project, f.store)).text()).toBe(built.js);
    expect((await serveExternalCode(new Request(`${pub.url}private/${entityArtifactPath(built.server)}`), project, f.store)).status).toBe(404);
    const gate = new FactoryGate({ get: () => {
      throw new Error('catalog listing must not compose an isolate');
    } }, `${PRIMARY}public/`, wrapped, providers);
    const offered = await gate.fetch(new Request(`${SITE}/api/server-action/`));
    expect(offered.status, await offered.clone().text()).toBe(200);
    expect(await offered.json()).toMatchObject({ modules: expect.arrayContaining([
      expect.objectContaining({ module: built.server }), expect.objectContaining({ module: 'builtin@1.0.0/door/server' }),
    ]) });
    expect(f.count()).toBe(count);
  });

  it('updates the live pin, retains historical browser artifacts and requires fresh server approval', async () => {
    const f = await fixture();
    const old = await f.seed();
    const first = await f.inspect();
    const installed = await f.call('POST', { ...f.select(), integrity: first.integrity });
    const { host } = await installed.json() as { host: IExternalTileHostRecord };
    f.setReviewed();
    await f.call('PATCH', { id: host.id, allowServerActions: true }, owner);
    await f.seed('1.1.0');
    const second = await f.inspect('1.1.0');
    const request = { ...f.select('1.1.0'), integrity: second.integrity, upgradeId: host.id };
    expect((await f.call('POST', request)).status).toBe(403);
    expect((await f.call('POST', request, owner)).status).toBe(200);
    const project = await f.current();
    expect(project.externalTileHosts?.[0]).toMatchObject({
      allowServerActions: false, pin: { version: '1.1.0', previous: [{ version: '1.0.0', integrity: first.integrity }] },
    });
    const pub = providersFor(f.template, project, SITE).find((p) => p.source === `ext/${host.id}`)?.connector;
    if (pub?.transport !== 'web') throw new Error('expected external public source');
    const publicIndex = await serveExternalCode(new Request(`${pub.url}index.json`), project, f.store);
    expect(await publicIndex.json()).toMatchObject({ palettes: { [PALETTE]: { latest: '1.1.0', versions: ['1.1.0', '1.0.0'] } } });
    expect(await (await serveExternalCode(new Request(`${pub.url}${old.artifact}`), project, f.store)).text()).toBe(old.js);
    const wrapped = externalCatalogFetch({ project, publicOrigin: SITE, store: f.store, fetch: f.fetchImpl });
    const currentManifest = await wrapped(`${pub.url}${PALETTE}@1.1.0/manifest.json`);
    expect(await currentManifest.json()).toMatchObject({ entities: expect.arrayContaining([
      { id: `${PALETTE}@1.0.0/hello/component` },
      { id: `${PALETTE}@1.1.0/hello/component` },
    ].map((entity) => expect.objectContaining(entity))) });
  });
});
