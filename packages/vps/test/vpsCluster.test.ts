import { describe, expect, it, vi } from 'vitest';
import type { INatsWebSocketLike } from '@mosetta/cluster-nats';
import { publicRegistryFor } from '@mosetta/host-platform/wiring';
import type { IHranaPipelineRequest } from '@mosetta/sqlite-http';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { VpsClusterCoordinator } from '../src/vpsClusterCoordinator';
import { VpsDatabaseRegistry } from '../src/vpsDatabaseRegistry';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { VPS_HEALTH_PATH, createVpsMainHandler } from '../src/vpsMainWorker';
import { hostOnlyLoader } from './hostOnlyLoader';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

interface IHubRouter {
  onFrame(socket: HubSocket, raw: Uint8Array): void;
  remove(socket: HubSocket): void;
}

class HubSocket implements INatsWebSocketLike {
  readyState = 1;

  binaryType = 'arraybuffer';

  onopen: ((event: unknown) => void) | null = null;

  onmessage: ((event: { readonly data: unknown }) => void) | null = null;

  onerror: ((event: unknown) => void) | null = null;

  onclose: ((event: unknown) => void) | null = null;

  constructor(private readonly hub: IHubRouter) {
    queueMicrotask(() => {
      this.onopen?.({});
      this.push(ENCODER.encode('INFO {"server_id":"hub"}\r\n'));
    });
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    const bytes = data instanceof Uint8Array
      ? data
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ENCODER.encode(data);
    this.hub.onFrame(this, bytes);
  }

  push(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  close(): void {
    this.readyState = 3;
    this.hub.remove(this);
    this.onclose?.({});
  }
}

class InMemoryNatsHub implements IHubRouter {
  private readonly subs: Array<{ socket: HubSocket; subject: string; sid: string }> = [];

  factory = (): INatsWebSocketLike => new HubSocket(this);

  onFrame(socket: HubSocket, raw: Uint8Array): void {
    const text = DECODER.decode(raw);
    const crlf = text.indexOf('\r\n');
    if (crlf < 0) return;
    const head = text.slice(0, crlf);
    if (head === 'PING') {
      socket.push(ENCODER.encode('PONG\r\n'));
      return;
    }
    if (head.startsWith('SUB ')) {
      const parts = head.split(' ');
      this.subs.push({ socket, subject: parts[1], sid: parts[parts.length - 1] });
      return;
    }
    if (head.startsWith('PUB ')) {
      const parts = head.split(' ');
      const subject = parts[1];
      const len = Number(parts[parts.length - 1]);
      const payload = raw.subarray(crlf + 2, crlf + 2 + len);
      for (const sub of [...this.subs]) {
        if (sub.subject !== subject) continue;
        const header = ENCODER.encode(`MSG ${subject} ${sub.sid} ${payload.byteLength}\r\n`);
        const frame = new Uint8Array(header.byteLength + payload.byteLength + 2);
        frame.set(header, 0);
        frame.set(payload, header.byteLength);
        frame.set([13, 10], header.byteLength + payload.byteLength);
        sub.socket.push(frame);
      }
    }
  }

  remove(socket: HubSocket): void {
    for (let i = this.subs.length - 1; i >= 0; i--) {
      if (this.subs[i].socket === socket) this.subs.splice(i, 1);
    }
  }
}

describe('VPS multi-node cluster coordination', () => {
  it('propagates public project cache invalidation across two VPS nodes over NATS', async () => {
    const hub = new InMemoryNatsHub();
    let reads = 0;
    let active = true;

    const makeMockDb = (): ISqlDatabase => ({
      prepare: () => ({
        bind: () => ({
          first: () => Promise.resolve(null),
          all: <T>() => {
            reads += 1;
            if (!active) return Promise.resolve({ results: [] as T[] });
            return Promise.resolve({
              results: [{
                id: 'proj-1',
                subdomain: 'demo',
                namespace: 'demo',
                status: 'active',
                mode: 'platform',
                ready: 1,
                storage_bucket: null,
                storage_prefix: 'projects/proj-1',
                created_at: '2026-11-29T00:00:00Z',
                palette_brand: null,
                palette_kind: null,
                palette_origin: null,
                palette_active: null,
                palette_added_at: null,
                palette_locked: null,
              } as unknown as T],
            });
          },
          run: () => Promise.resolve({ meta: { changes: 0 } }),
        }),
        first: () => Promise.resolve(null),
        all: <T>() => Promise.resolve({ results: [] as T[] }),
        run: () => Promise.resolve({ meta: { changes: 0 } }),
      }),
      batch: () => Promise.resolve([]),
      exec: () => Promise.resolve({}),
    });

    const db1 = makeMockDb();
    const db2 = makeMockDb();
    const node1 = new VpsClusterCoordinator({
      env: { VPS_NODE_ID: 'vps-1', NATS_URL: 'ws://nats:8080' },
      registryDb: db1,
      cacheScopeKey: 'vps',
      webSocketFactory: hub.factory,
    });
    const node2 = new VpsClusterCoordinator({
      env: { VPS_NODE_ID: 'vps-2', NATS_URL: 'ws://nats:8080' },
      registryDb: db2,
      cacheScopeKey: 'vps',
      webSocketFactory: hub.factory,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(node1.natsConnected).toBe(true);
    expect(node2.natsConnected).toBe(true);

    // Request 1 populates node2's cross-request publicProjectRecords cache.
    expect((await publicRegistryFor(db2, db2, 'vps').bySubdomain('demo'))?.id).toBe('proj-1');
    expect(reads).toBe(1);
    // Request 2 hits cross-request cache without querying DB again.
    expect((await publicRegistryFor(db2, db2, 'vps').bySubdomain('demo'))?.id).toBe('proj-1');
    expect(reads).toBe(1);

    // Site is removed on node1 -> node1 broadcasts invalidation -> request 3 on node2 immediately sees null.
    active = false;
    node1.onPublicProjectInvalidated('demo');
    await new Promise((r) => setTimeout(r, 10));

    expect(await publicRegistryFor(db2, db2, 'vps').bySubdomain('demo')).toBeNull();
    expect(reads).toBe(2);

    node1.dispose();
    node2.dispose();
  });

  it('reports nodeId and cluster status in /__mosetta_vps_health__ and routes SQLD_SHARDS', async () => {
    const hub = new InMemoryNatsHub();
    const handler = createVpsMainHandler(
      {
        PLATFORM_DOMAIN: 'mosetta.example.com',
        PROJECTS_DOMAIN: 'mosetta.example.com',
        VPS_NODE_ID: 'vps4gb',
        NATS_URL: 'ws://10.10.0.1:8080',
      },
      { loader: hostOnlyLoader(), natsWebSocketFactory: hub.factory },
    );

    await new Promise((r) => setTimeout(r, 20));
    const res = await handler(new Request(`http://127.0.0.1:9000${VPS_HEALTH_PATH}`));
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; nodeId: string; cluster: { natsConfigured: boolean; natsConnected: boolean } };
    expect(body).toMatchObject({
      ok: true,
      nodeId: 'vps4gb',
      cluster: { natsConfigured: true, natsConnected: true },
    });
    handler.dispose();

    const cfg = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.example.com',
      PROJECTS_DOMAIN: 'mosetta.example.com',
      SQLD_URL: 'http://sqld:8080',
      SQLD_SHARDS: 'http://10.10.0.1:8082|http://10.10.0.1:8081,http://10.10.0.2:8082|http://10.10.0.2:8081',
    });
    const requestedUrls: string[] = [];
    const registry = new VpsDatabaseRegistry({
      config: cfg,
      runtime: {},
      mediaProfile: null,
      baseFetch: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes('/v1/namespaces/')) return Promise.resolve(new Response('{}', { status: 200 }));
        return Promise.resolve(Response.json({
          baton: null,
          base_url: null,
          results: [
            { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } },
            { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } },
            { type: 'ok', response: { type: 'close' } },
          ],
        }));
      },
      now: Date.now,
    });

    await registry.openAppDatabase('site-a')!.query('SELECT 1', []);
    expect(requestedUrls.some((u) => u.includes('/v1/namespaces/app-site-a/create'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/v2/pipeline'))).toBe(true);
  });

  it('uses SQLD_PRIMARY_URL for strongRegistryDb and bypasses loopback for external OIDC on a projectsDomain subdomain', async () => {
    const cfg = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.link',
      PROJECTS_DOMAIN: 'mosetta.link',
      SQLD_URL: 'http://sqld-replica:8080',
      SQLD_PRIMARY_URL: 'http://sqld-primary:8088',
      DEV_IDP_ENABLED: '0',
      OIDC_ISSUER: 'https://idp.mosetta.link',
    });
    const seenUrls: string[] = [];
    const okPipeline = (): Promise<Response> => Promise.resolve(Response.json({
      baton: null,
      base_url: null,
      results: [
        { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } },
        { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } },
        { type: 'ok', response: { type: 'close' } },
      ],
    }));
    const registry = new VpsDatabaseRegistry({
      config: cfg,
      runtime: {},
      mediaProfile: null,
      baseFetch: (input) => {
        seenUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return okPipeline();
      },
      now: Date.now,
    });

    await registry.registryDb!.prepare('SELECT 1').all();
    await registry.strongRegistryDb!.prepare('SELECT 1').all();
    expect(seenUrls).toEqual([
      'http://sqld-replica:8080/v2/pipeline',
      'http://sqld-primary:8088/v2/pipeline',
    ]);

    const externalFetches: string[] = [];
    const worker = createVpsMainHandler(
      {
        PLATFORM_DOMAIN: 'mosetta.link',
        PROJECTS_DOMAIN: 'mosetta.link',
        DEV_IDP_ENABLED: '0',
        OIDC_ISSUER: 'https://idp.mosetta.link',
      },
      {
        loader: hostOnlyLoader(),
        fetchImpl: (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          externalFetches.push(url);
          return Promise.resolve(Response.json({ issuer: 'https://idp.mosetta.link' }));
        },
      },
    );
    const idpRes = await worker.internalFetch('https://idp.mosetta.link/.well-known/openid-configuration');
    expect(idpRes.status).toBe(200);
    expect(externalFetches).toEqual(['https://idp.mosetta.link/.well-known/openid-configuration']);
    worker.dispose();
  });
});

describe('VPS internal database migrations after namespace provisioning', () => {
  const migration = { name: 'fixture', sql: 'CREATE TABLE fixture (id TEXT)' };

  function registryWithMissingNamespace(message: string, failures = 1) {
    const config = resolveVpsConfig({
      SQLD_URL: 'http://sqld:8080',
      SQLD_NAMESPACE_URL: 'http://ns-router:8082',
      SQLD_NAMESPACE_MODE: 'path',
      SQLD_ADMIN_URL: 'http://sqld:8081',
    });
    const requests: string[] = [];
    const transactions: string[][] = [];
    const emptyResult = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
    const registry = new VpsDatabaseRegistry({
      config,
      runtime: {},
      mediaProfile: null,
      now: Date.now,
      baseFetch: async (input, init) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        requests.push(pathname);
        if (pathname.startsWith('/v1/namespaces/')) return Response.json({});
        if (failures > 0) {
          failures -= 1;
          return Response.json({ error: message }, { status: 404 });
        }
        const payload = await request.json() as IHranaPipelineRequest;
        const results = payload.requests.map((entry) => {
          if (entry.type === 'batch') {
            transactions.push(entry.batch.steps.map(({ stmt }) => stmt.sql));
            return { type: 'ok', response: { type: 'batch', result: {
              step_results: entry.batch.steps.map(() => emptyResult),
              step_errors: entry.batch.steps.map(() => null),
            } } };
          }
          return { type: 'ok', response: { type: entry.type, result: emptyResult } };
        });
        return Response.json({ results });
      },
    });
    return { registry, requests, transactions };
  }

  it.each([
    'Namespace `internal-fixture` doesn\'t exist',
    'Replicator error: Requested namespace doesn\'t exist',
  ])('retries the sqld namespace readiness response (%s) before applying the migration once', async (message) => {
    const { registry, requests, transactions } = registryWithMissingNamespace(message);
    await expect(registry.openInternalDatabase('fixture')!.migrate([migration])).resolves.toEqual(['fixture']);
    expect(requests).toEqual([
      '/v1/namespaces/internal-fixture/create',
      '/ns/internal-fixture/v2/pipeline',
      '/ns/internal-fixture/v2/pipeline',
      '/ns/internal-fixture/v2/pipeline',
    ]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toContain(migration.sql);
  });

  it('propagates an unrelated HTTP 404 without retrying migrations', async () => {
    const { registry, requests, transactions } = registryWithMissingNamespace('route not found');
    await expect(registry.openInternalDatabase('fixture')!.migrate([migration])).rejects.toMatchObject({ status: 404 });
    expect(requests).toHaveLength(2);
    expect(transactions).toHaveLength(0);
  });

  it('retries transient sqld namespace readiness 404s for query and batch after provisioning', async () => {
    const { registry, requests } = registryWithMissingNamespace('Replicator error: Requested namespace doesn\'t exist', 2);
    await expect(registry.openInternalDatabase('fixture')!.query('SELECT 1', [])).resolves.toMatchObject({ rows: [] });
    expect(requests).toEqual([
      '/v1/namespaces/internal-fixture/create',
      '/ns/internal-fixture/v2/pipeline',
      '/ns/internal-fixture/v2/pipeline',
      '/ns/internal-fixture/v2/pipeline',
    ]);

    const batchCase = registryWithMissingNamespace('Namespace `app-fixture` doesn\'t exist', 1);
    await expect(batchCase.registry.openAppDatabase('fixture')!.batch([{ sql: 'SELECT 1', params: [] }])).resolves.toHaveLength(1);
    expect(batchCase.requests).toEqual([
      '/v1/namespaces/app-fixture/create',
      '/ns/app-fixture/v2/pipeline',
      '/ns/app-fixture/v2/pipeline',
    ]);
  });

  it('propagates a namespace error once the readiness retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const { registry, requests, transactions } = registryWithMissingNamespace('Namespace `internal-fixture` doesn\'t exist', 10);
      const failure = expect(registry.openInternalDatabase('fixture')!.migrate([migration])).rejects.toMatchObject({ status: 404 });
      await vi.runAllTimersAsync();
      await failure;
      expect(requests).toHaveLength(7);
      expect(transactions).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
