import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { signRequest, StoreCapabilityCore } from '../../stores/src/stores';
import { REGISTRY_MIGRATIONS, SqlContentManifest } from '../../tenancy/src/tenancy';
import { createVpsMainHandler } from '../../vps/src/vpsMainWorker';
import { d1Like } from '../tenancy/sqlite';

const s3 = 'https://garage:3900';
const code = 'https://code.example.test';
const credentials = { accessKeyId: 'publisher', secretAccessKey: 'fixture-writer' };
const codeKey = '/projects/platform/index.json';
const depsKey = '/projects/platform/deps/index.json';
const manifestKey = '/mosetta-projects/projects/site/manifest.json';
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-vps-sql-objects-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'registry.sqlite');
  const primary = new DatabaseSync(path);
  cleanup.push(() => primary.close());
  primary.exec('PRAGMA foreign_keys=ON');
  for (const step of REGISTRY_MIGRATIONS) primary.exec(step.sql);
  const legacy = new Map<string, { bytes: string; tag: string }>();
  const rawMutations: string[] = [];
  const rawReads: string[] = [];
  const control: { pauseNextRead?: () => Promise<void> } = {};
  const fetchImpl: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== 'garage') throw new Error('Unexpected request outside fixture Garage');
    if (!['GET', 'HEAD'].includes(request.method)) {
      rawMutations.push(url.pathname);
      return Promise.resolve(new Response(null, { headers: { etag: '"unsafe-garage-write"' } }));
    }
    const object = legacy.get(url.pathname);
    rawReads.push(url.pathname);
    const pause = control.pauseNextRead;
    control.pauseNextRead = undefined;
    return (pause?.() ?? Promise.resolve()).then(() => object
      ? new Response(request.method === 'HEAD' ? null : object.bytes, {
        headers: { etag: object.tag, 'content-type': 'application/json' },
      })
      : new Response(null, { status: 404 }));
  };
  const node = () => {
    const raw = new DatabaseSync(path);
    const handler = createVpsMainHandler({
      PLATFORM_DOMAIN: 'example.test', PROJECTS_DOMAIN: 'sites.example.test', CODE_PUBLIC_ORIGIN: code,
      S3_INTERNAL_ENDPOINT: 'http://garage:3900', S3_PUBLIC_ENDPOINT: 'https://s3.example.test',
      S3_MUTABLE_OBJECTS_SQL: '1', S3_ACCESS_KEY_ID: credentials.accessKeyId,
      S3_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      S3_PUBLIC_READ_ACCESS_KEY_ID: 'reader', S3_PUBLIC_READ_SECRET_ACCESS_KEY: 'fixture-reader',
    }, { registryDb: d1Like(raw), fetchImpl });
    const close = () => {
      handler.dispose?.();
      raw.close();
    };
    cleanup.push(close);
    return handler;
  };
  return { primary, legacy, node, rawMutations, rawReads, control };
}

function writer(node: ReturnType<typeof createVpsMainHandler>) {
  return new StoreCapabilityCore({
    provider: {
      name: 'public', store: 'public-code', intent: 'read-write',
      connector: { transport: 's3', endpoint: s3 + '/', bucket: 'mosetta-code', prefix: 'projects/platform/', credentials },
    },
    mode: 'read-write',
  }, node.internalFetch);
}

async function objectRequest(
  node: ReturnType<typeof createVpsMainHandler>,
  path: string,
  options: { method?: string; body?: string; conditions?: Record<string, string> } = {},
): Promise<Response> {
  const method = options.method ?? 'GET', url = s3 + path;
  const signed = await signRequest({ method, url, credentials, body: options.body });
  return node.internalFetch(url, { method, headers: { ...signed, ...options.conditions }, body: options.body });
}

describe('VPS mutable object routing', () => {
  it('switches catalogue ETags atomically across independent VPS runtimes and serves the public URL', async () => {
    const f = fixture();
    const left = f.node(), right = f.node();
    f.legacy.set('/mosetta-code' + codeKey, { bytes: 'old', tag: '"legacy"' });

    expect(await (await left(new Request(code + codeKey))).text()).toBe('old');
    expect(await (await right(new Request(code + codeKey))).text()).toBe('old');
    expect(f.rawReads).toEqual(['/mosetta-code' + codeKey]);
    const competing = await Promise.all([
      writer(left).put('index.json', 'one', { ifMatch: '"legacy"' }),
      writer(right).put('index.json', 'two', { ifMatch: '"legacy"' }),
    ]);
    expect(competing.map((res) => res.status).sort()).toEqual([200, 412]);
    const winner = competing[0].ok ? 'one' : 'two';
    const restarted = f.node();
    for (const node of [left, right, restarted]) {
      const read = await node(new Request(code + codeKey));
      expect(await read.text()).toBe(winner);
      const tag = read.headers.get('etag')!;
      expect(tag).not.toBe('"legacy"');
      expect((await node(new Request(code + codeKey, { method: 'HEAD' }))).headers.get('etag')).toBe(tag);
      expect((await node(new Request(code + codeKey, { headers: { 'if-none-match': tag } }))).status).toBe(304);
    }
    expect(f.legacy.get('/mosetta-code' + codeKey)?.bytes).toBe('old');
    expect((await restarted(new Request(code + depsKey))).status).toBe(404);
    expect(f.primary.prepare('SELECT 1 FROM vps_mutable_objects WHERE object_key=?').get(depsKey.slice(1))).toBeUndefined();
    const firstWriters = await Promise.all([left, right].map((node) => writer(node).put('deps/index.json', 'deps', { ifNoneMatch: '*' })));
    expect(firstWriters.map((res) => res.status).sort()).toEqual([200, 412]);
    expect(await (await restarted(new Request(code + depsKey))).text()).toBe('deps');
    expect((await writer(right).delete('index.json')).status).toBe(204);
    expect((await restarted(new Request(code + codeKey))).status).toBe(404);
    expect(f.rawMutations).toEqual([]);
  });

  it('keeps a legacy read migrating the same key from replacing a concurrent publication', async () => {
    const f = fixture();
    const left = f.node(), right = f.node();
    f.legacy.set('/mosetta-code' + codeKey, { bytes: 'old', tag: '"legacy"' });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.control.pauseNextRead = () => {
      started.resolve();
      return finish.promise;
    };
    const pending = left(new Request(code + codeKey));
    await started.promise;
    const written = await writer(right).put('index.json', 'accepted', { ifMatch: '"legacy"' });
    finish.resolve();
    expect(written.status).toBe(200);
    expect(await (await pending).text()).toBe('accepted');
    expect(await (await right(new Request(code + codeKey))).text()).toBe('accepted');
    expect(f.rawMutations).toEqual([]);
  });

  it('makes a committed manifest readable on both nodes when the publisher stops before writing its object', async () => {
    const f = fixture();
    const left = f.node(), right = f.node();
    f.primary.exec(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_prefix,created_at)
      VALUES ('site','site','active',0,'shared','projects/site/','2026-01-01')`);
    const manifests = new SqlContentManifest(d1Like(f.primary));
    const legacy = await manifests.seedInitial({ projectId: 'site', revision: 1, generation: 'previous', entities: [] });
    f.legacy.set(manifestKey, { bytes: JSON.stringify(legacy), tag: '"legacy"' });
    f.primary.exec(`UPDATE projects SET ready=1 WHERE id='site';
      BEGIN;
      UPDATE project_content_heads SET revision=2,generation='accepted' WHERE project_id='site';
      INSERT INTO project_content_gone(project_id,pattern) VALUES ('site','/old');
      COMMIT;`);

    const responses = await Promise.all([left, right].map((node) => objectRequest(node, manifestKey)));
    expect(responses[0].headers.get('etag')).toBe(responses[1].headers.get('etag'));
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ revision: 2, generation: 'accepted', gone: ['/old'] });
    }
    expect((await manifests.readHead('site'))?.syncedRevision).toBe(2);
    expect((await objectRequest(left, manifestKey, {
      method: 'PUT', body: JSON.stringify(legacy), conditions: { 'if-match': '"legacy"' },
    })).status).toBe(412);
    expect(await (await objectRequest(f.node(), manifestKey)).json()).toMatchObject({ revision: 2 });
    expect(f.rawMutations).toEqual([]);
  });
});
