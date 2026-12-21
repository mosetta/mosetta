import { describe, expect, it, vi } from 'vitest';
import { invalidatePublicProjectRecord, publicRegistryFor } from '@mosetta/host-platform/wiring';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { DirectClusterBus } from '../src/directClusterBus';
import { CLUSTER_PATH, NODE_HEADER, SESSION_HEADER } from '../src/directClusterClient';
import { VpsClusterCoordinator } from '../src/vpsClusterCoordinator';
import { VpsDatabaseRegistry } from '../src/vpsDatabaseRegistry';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { createVpsMainHandler, VPS_HEALTH_PATH } from '../src/vpsMainWorker';
import type { IVpsEnv } from '../src/vpsTypes';
import { hostOnlyLoader } from './hostOnlyLoader';

const base = 'http://primary.test:9091';
const token = crypto.randomUUID();
const primary = { MOSETTA_CLUSTER_ROLE: 'primary', MOSETTA_CLUSTER_TOKEN: token, VPS_NODE_ID: 'primary' } as const;
const worker = { ...primary, MOSETTA_CLUSTER_ROLE: 'worker', MOSETTA_CLUSTER_URL: base, VPS_NODE_ID: 'worker' } as const;
const headers = { authorization: 'Bearer ' + token, [NODE_HEADER]: 'worker' };

function connectTo(bus: DirectClusterBus): typeof fetch {
  return (input, init) => bus.fetch(new Request(input, init));
}

function service(env: IVpsEnv & { VPS_NODE_ID: string }, transport?: typeof fetch, invalidate = vi.fn()) {
  const bus = new DirectClusterBus(env.VPS_NODE_ID, {
    env, fetch: transport ?? fetch, now: Date.now, invalidate,
  });
  const received = vi.fn();
  const subscription = bus.subscribe('cache.project.invalidate', received);
  bus.start();
  return { bus, invalidate, received, subscription };
}

describe('VPS direct cluster control channel', () => {
  it('only accepts authenticated peers on a private primary session', async () => {
    const { bus, received, subscription } = service(primary);
    const url = base + CLUSTER_PATH;
    const run = (init?: RequestInit) => bus.fetch(new Request(url, init));
    const send = (id: string, body: string) => run({
      method: 'POST', headers: { ...headers, [SESSION_HEADER]: id }, body,
    });
    try {
      expect((await run()).status).toBe(401);
      expect((await run({ headers: { ...headers, authorization: 'Bearer ' + crypto.randomUUID() } })).status).toBe(401);
      expect((await run({ headers: { ...headers, [NODE_HEADER]: 'primary' } })).status).toBe(400);
      expect((await run({ headers, method: 'DELETE' })).status).toBe(405);
      expect((await bus.fetch(new Request(base + '/unknown', { headers }))).status).toBe(404);
      const old = await run({ headers });
      const fresh = await run({ headers });
      await old.body?.cancel();
      expect(bus.connected).toBe(true);
      const frame = JSON.stringify({ nodeId: 'worker', ts: 1, topic: 'cache.project.invalidate', payload: 'a' });
      const id = fresh.headers.get(SESSION_HEADER)!;
      expect((await send(old.headers.get(SESSION_HEADER)!, frame)).status).toBe(409);
      expect((await send(id, frame.replace('worker', 'other'))).status).toBe(400);
      expect((await send(id, frame + '\n{')).status).toBe(400);
      expect((await send(id, 'x'.repeat(65554))).status).toBe(400);
      expect((await send(id, new Array(17).fill(frame).join('\n'))).status).toBe(400);
      expect(received).not.toHaveBeenCalled();
      expect((await send(id, frame)).status).toBe(204);
      expect(received).toHaveBeenCalledOnce();
      subscription.unsubscribe();
      await fresh.body?.cancel();
      expect(bus.connected).toBe(false);
      expect((await send(id, frame)).status).toBe(409);
    } finally {
      bus.close();
    }
  });

  it('relays events to other workers, batches queued hits and never echoes the sender', async () => {
    const host = service(primary);
    const first = service(worker, connectTo(host.bus));
    const second = service({ ...worker, VPS_NODE_ID: 'second' }, connectTo(host.bus));
    try {
      await vi.waitFor(() => expect(second.bus.connected && first.bus.connected).toBe(true));
      expect((await first.bus.fetch(new Request(base + CLUSTER_PATH, { headers }))).status).toBe(404);
      for (let i = 0; i < 40; i++) expect(first.bus.publish('cache.project.invalidate', { i })).toBe(true);
      await vi.waitFor(() => expect(second.received).toHaveBeenCalledTimes(40));
      expect(host.received).toHaveBeenCalledTimes(40);
      expect(first.received).not.toHaveBeenCalled();
      expect(first.invalidate).toHaveBeenCalledTimes(2);
      expect(second.received).toHaveBeenLastCalledWith({ i: 39 }, expect.objectContaining({ nodeId: 'worker' }));
      expect(host.bus.publish('cache.project.invalidate', 'x'.repeat(4096))).toBe(false);
      expect(host.bus.publish('cache.project.invalidate', 'new')).toBe(true);
      await vi.waitFor(() => expect(first.received).toHaveBeenCalledWith('new', expect.objectContaining({ nodeId: 'primary' })));
    } finally {
      first.bus.close();
      second.bus.close();
      host.bus.close();
    }
  });

  it('disconnects a slow stream and a full outbound queue instead of growing either unboundedly', async () => {
    const host = service(primary);
    const stream = await host.bus.fetch(new Request(base + CLUSTER_PATH, { headers }));
    const first = service({ ...worker, VPS_NODE_ID: 'first' }, connectTo(host.bus));
    try {
      await vi.waitFor(() => expect(first.bus.connected).toBe(true));
      for (let i = 0; i < 48; i++) host.bus.publish('cache.project.invalidate', 'x'.repeat(3800));
      expect(host.bus.connected).toBe(false);
      for (let i = 0; i < 256; i++) expect(first.bus.publish('cache.project.invalidate', { i })).toBe(true);
      expect(first.bus.publish('cache.project.invalidate', {})).toBe(false);
      expect(first.bus.connected).toBe(false);
      expect(first.bus.publish('cache.project.invalidate', {})).toBe(false);
    } finally {
      first.bus.close();
      host.bus.close();
      await stream.body?.cancel();
    }
  });

  it('fails over to the local limiter for a broken return path and refreshes both caches when reconnecting', async () => {
    const host = service(primary);
    let fail = true;
    const first = service(worker, (input, init) => {
      if (init?.method !== 'POST') return connectTo(host.bus)(input, init);
      if (fail) return Promise.resolve(new Response(null, { status: 409 }));
      return connectTo(host.bus)(input, init);
    });
    try {
      await vi.waitFor(() => expect(first.bus.connected).toBe(true));
      first.bus.publish('cache.project.invalidate', 'discard');
      await vi.waitFor(() => expect(first.bus.connected).toBe(false));
      fail = false;
      await vi.waitFor(() => expect(first.bus.connected).toBe(true));
      expect(first.invalidate).toHaveBeenCalledTimes(2);
      expect(host.invalidate).toHaveBeenCalledTimes(2);
      first.bus.publish('cache.project.invalidate', 'fresh');
      await vi.waitFor(() => expect(host.received).toHaveBeenCalledOnce());
      expect(host.received).toHaveBeenCalledWith('fresh', expect.anything());
    } finally {
      first.bus.close();
      host.bus.close();
    }
  });

  it('validates role, private URL and token before accepting traffic', () => {
    expect(() => service({ ...primary, MOSETTA_CLUSTER_TOKEN: 'weak' })).toThrow(/token/);
    expect(() => service({ ...worker, MOSETTA_CLUSTER_URL: base + '/bad' })).toThrow(/private/);
    expect(() => new DirectClusterBus('p', { env: { MOSETTA_CLUSTER_TOKEN: token }, fetch, now: Date.now, invalidate: vi.fn() })).toThrow(/ROLE/);
  });

  it('keeps cluster access separate from public dispatch and reports live health on both hosts', async () => {
    const one = createVpsMainHandler(primary, { loader: hostOnlyLoader() });
    const two = createVpsMainHandler(worker, {
      loader: hostOnlyLoader(),
      fetchImpl: (input, init) => one.clusterFetch(new Request(input, init)),
    });
    const health = async (handler: typeof one) => {
      const result = await handler(new Request(base + VPS_HEALTH_PATH));
      return result.json() as Promise<{ cluster: { directConfigured: boolean; directConnected: boolean } }>;
    };
    try {
      await vi.waitFor(async () => expect((await health(two)).cluster.directConnected).toBe(true));
      expect((await health(one)).cluster).toMatchObject({ directConfigured: true, directConnected: true, natsConfigured: false });
      expect((await one(new Request(base + CLUSTER_PATH, { headers }))).headers.has(SESSION_HEADER)).toBe(false);
      await two.dispose();
      await vi.waitFor(async () => expect((await health(one)).cluster.directConnected).toBe(false));
    } finally {
      await two.dispose();
      await one.dispose();
    }
  });

  it('enforces peer hits on both nodes and still enforces locally while disconnected', async () => {
    const one = new VpsClusterCoordinator({ env: primary, registryDb: null });
    const two = new VpsClusterCoordinator({
      env: worker, registryDb: null, fetchImpl: (input, init) => one.clusterFetch(new Request(input, init)),
    });
    try {
      await vi.waitFor(() => expect(two.directConnected).toBe(true));
      for (let i = 0; i < 30; i++) {
        expect((await one.rateLimiter.limit({ key: 'one' })).success).toBe(true);
        expect((await two.rateLimiter.limit({ key: 'two' })).success).toBe(true);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      expect((await two.rateLimiter.limit({ key: 'one' })).success).toBe(false);
      expect((await one.rateLimiter.limit({ key: 'two' })).success).toBe(false);
      one.dispose();
      await vi.waitFor(() => expect(two.directConnected).toBe(false));
      expect((await two.rateLimiter.limit({ key: 'two' })).success).toBe(false);
      expect((await two.rateLimiter.limit({ key: 'other' })).success).toBe(true);
    } finally {
      two.dispose();
      one.dispose();
    }
  });

  it('does not repopulate stale entries from a lookup started before reconnect', async () => {
    const held = Promise.withResolvers<unknown>();
    const all = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValue({ results: [] });
    const db = { prepare: () => ({ bind: () => ({ all }) }) } as unknown as ISqlDatabase;
    const pending = publicRegistryFor(db, db, 'vps').bySubdomain('site');
    await vi.waitFor(() => expect(all).toHaveBeenCalledOnce());
    invalidatePublicProjectRecord(db, undefined, 'vps');
    const fresh = publicRegistryFor(db, db, 'vps').bySubdomain('site');
    held.resolve({ results: [{ id: 'a', status: 'active', ready: 1, subdomain: 'site' }] });
    await pending;
    await expect(fresh).resolves.toBeNull();
    await expect(publicRegistryFor(db, db, 'vps').bySubdomain('site')).resolves.toBeNull();
  });

  it('clears only the affected project cache scope on reconnection', async () => {
    const all = vi.fn().mockResolvedValue({ results: [{ id: 'a', status: 'active', ready: 1, subdomain: 'site' }] });
    const db = { prepare: () => ({ bind: () => ({ all }) }) } as unknown as ISqlDatabase;
    const lookup = (scope: string) => publicRegistryFor(db, db, scope).bySubdomain('site');
    await lookup('vps');
    await lookup('other');
    expect(all).toHaveBeenCalledTimes(2);
    const one = new VpsClusterCoordinator({ env: primary, registryDb: db });
    const two = new VpsClusterCoordinator({
      env: worker, registryDb: null, fetchImpl: (input, init) => one.clusterFetch(new Request(input, init)),
    });
    try {
      await vi.waitFor(() => expect(two.directConnected).toBe(true));
      await lookup('vps');
      await lookup('other');
      expect(all).toHaveBeenCalledTimes(3);
      two.onPublicProjectInvalidated('site');
      await new Promise(resolve => setTimeout(resolve, 10));
      await lookup('vps');
      expect(all).toHaveBeenCalledTimes(4);
    } finally {
      two.dispose();
      one.dispose();
    }
  });
});

it('routes tenant pipelines to the writer with x-namespace, retaining direct local registry reads', async () => {
  const config = resolveVpsConfig({
    SQLD_URL: 'http://sqld-replica:8080', SQLD_PRIMARY_URL: 'http://sqld-primary:8088',
    SQLD_NAMESPACE_URL: 'http://sqld-primary:8088', SQLD_NAMESPACE_MODE: 'header',
  });
  const requests: string[] = [];
  const registry = new VpsDatabaseRegistry({
    config, mediaProfile: null, runtime: {}, now: Date.now,
    baseFetch: (input, init) => {
      const req = new Request(input, init);
      requests.push(req.url + ' ' + (req.headers.get('x-namespace') ?? 'default'));
      const empty = { cols: [], rows: [], affected_row_count: 0 };
      return Promise.resolve(Response.json({ results: [
        { type: 'ok', response: { type: 'execute', result: empty } },
        { type: 'ok', response: { type: 'execute', result: empty } },
        { type: 'ok', response: { type: 'close' } },
      ] }));
    },
  });
  await registry.registryDb!.prepare('SELECT 1').all();
  await registry.strongRegistryDb!.prepare('SELECT 1').all();
  await registry.openAppDatabase('site-a')!.query('SELECT 1', []);
  await registry.openInternalDatabase('site-a')!.query('SELECT 1', []);
  expect(requests).toEqual([
    'http://sqld-replica:8080/v2/pipeline default',
    'http://sqld-primary:8088/v2/pipeline default',
    'http://sqld-primary:8088/v2/pipeline app-site-a',
    'http://sqld-primary:8088/v2/pipeline internal-site-a',
  ]);
});
