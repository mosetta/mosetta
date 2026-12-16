import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApiOperatorRoute } from '../../host-platform/src/wiring/apiWiringRoutes';
import { handlePlatformInternalRoutes } from '../../host-platform/src/wiring/platformWiringInternal';
import { paletteTarget, parsePaletteTemplate } from '../../host-platform/src/platform/apiConfig';
import { providersFor } from '../../host-platform/src/platform/provisioningStores';
import type { IStoreConnector } from '../../stores/src/stores';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import { cleanupProjectIo, projectIoFixture } from '../platform/projectIoFixture';
import { rpcOf } from '../platform/sqlBoundaryFixture';

afterEach(cleanupProjectIo);

const day = 86_400_000;
const stale = 'releases/bindings/kit@1.2.3/manifest.json';
const current = 'releases/bindings/kit@2.0.0/manifest.json';
const referenced = 'releases/bindings/kit@1.0.0/manifest.json';
const liveBlob = 'blobs/' + 'a'.repeat(64) + '.json';
const orphan = 'blobs/' + 'b'.repeat(64) + '.json';
const internalSecret = 'internal-gc-test';

function provider(store: IStoreConnector['store'], bucket: string, prefix: string, intent: 'read' | 'read-write' = 'read-write'): IStoreConnector {
  return { name: bucket, store, intent, connector: { transport: 's3', endpoint: 'https://storage.test/', bucket, prefix,
    credentials: { accessKeyId: bucket, secretAccessKey: 'fixture-only' } } };
}

function transport(files: Map<string, string>, allowed: string[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    await request.body?.cancel();
    const url = new URL(request.url);
    const [bucket, ...parts] = decodeURIComponent(url.pathname).slice(1).split('/');
    if (!allowed.includes(bucket)) throw new Error('Crossed the store boundary');
    if (url.searchParams.has('list-type')) {
      const prefix = bucket + '/' + url.searchParams.get('prefix');
      const contents = [...files.keys()].filter((name) => name.startsWith(prefix))
        .map((key) => ({ key: key.slice(bucket.length + 1), size: 12, lastModifiedMs: Date.now() - 3 * day }));
      return Response.json({ contents });
    }
    const key = [bucket, ...parts].join('/');
    if (request.method === 'DELETE') {
      files.delete(key);
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'GET') throw new Error('Unexpected request');
    return files.has(key) ? new Response(files.get(key), { headers: { etag: '"fixture"' } }) : new Response(null, { status: 404 });
  });
}

async function setup(extra = 0) {
  const f = await projectIoFixture();
  const id = f.projectId;
  const now = new Date().toISOString();
  for (let i = 0; i < extra; i++) {
    f.db.prepare(`INSERT INTO projects(id,subdomain,status,mode,storage_prefix,created_at,namespace,ready)
      VALUES (?,?,'active','shared',?,?,?,1)`).run('id-' + i, 'test-' + i, 'projects/id-' + i + '/', now, 'test-' + i);
  }
  f.db.prepare('INSERT OR IGNORE INTO project_scopes(project_id,id,title,title_key,description,created_at) VALUES (?,\'common\',\'Common\',\'common\',\'\',?)').run(id, now);
  f.db.prepare(`INSERT INTO resource_ownership(project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state)
    VALUES (?,'home','pages','home','inc-home','common',1,'live')`).run(id);
  f.db.prepare(`INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev,locked,deleted)
    VALUES (?,'home','pages','home',1,2,0,0)`).run(id);
  f.db.prepare(`INSERT INTO project_content_versions(project_id,resource_id,rev,status,blob_key,blob_sha256,created_at_ms)
    VALUES (?,'home',1,'published',?,?,?)`).run(id, liveBlob, 'a'.repeat(64), Date.now());
  const files = new Map([
    ['public/projects/project/' + stale, 'digest'],
    ['private/projects/project/' + stale, 'binding'],
    ['private/projects/project/' + referenced, 'binding'],
    ['private/projects/project/' + current, 'binding'],
    ['private/projects/project/index.json', JSON.stringify({ version: 1, palettes: { kit: { latest: '2.0.0', versions: ['2.0.0'] } } })],
    ['private/projects/platform/' + stale, 'unrelated'],
    ['public/projects/project/kit@1.2.3/file.js', 'incomplete'],
    ['content/projects/' + id + '/' + liveBlob, JSON.stringify({ tree: { reference: 'kit@1.0.0/card' } })],
    ['content/projects/' + id + '/' + orphan, '{}'],
  ]);
  const codeFetch = transport(files, ['public', 'private']);
  const contentFetch = transport(files, ['content', 'media']);
  const template = [
    provider('content', 'content', '{contentPrefix}'), provider('media', 'media', 'projects/{projectId}/'),
    provider('private-code', 'shared', 'projects/platform/', 'read'),
    provider('private-code', 'palette-private', 'projects/{subdomain}/', 'read'),
  ];
  const publishTargets = JSON.stringify({ palettes: { providers: [
    provider('public-code', 'public', 'projects/{subdomain}/'), provider('private-code', 'private', 'projects/{subdomain}/'),
  ] } });
  const sql = { ...f.sql, prepare: vi.fn(f.sql.prepare) };
  const callers = await f.authority.resolve();
  const delegated = vi.fn(async (request: Request) => {
    const response = await handlePlatformInternalRoutes(request, {
      internalSecret,
      previewReadConfig: () => ({ database: sql, ticketKey: 'fixture', providers: (project: IProjectRecord) => providersFor(template, project) }),
      contentFetch: () => contentFetch,
      internalHttp: vi.fn(), projectAuthorizationSource: vi.fn(),
    });
    return response ?? new Response(null, { status: 404 });
  });
  const codeTemplate = parsePaletteTemplate(publishTargets)!;
  const config = {
    database: sql, cabinetProjectId: id, ttlMs: 10_000, verifier: f.verifier, permissions: f.permissions,
    sources: { bind: vi.fn(), check: vi.fn() }, storeFetch: codeFetch,
    providers: () => [provider('private-code', 'shared', 'projects/platform/', 'read')],
    target: (project: IProjectRecord) => {
      const { providers } = paletteTarget(codeTemplate, 'kit', project.subdomain);
      return { public: providers[0], private: providers[1] };
    },
  };
  const run = async (payload: Record<string, unknown> = {}) => handleApiOperatorRoute(new Request('https://api.test/v1/operator/gc', {
    method: 'POST', body: JSON.stringify(payload),
  }), {
    target: () => ({ cabinetProjectId: id, operatorPermission: 'code.release', open: () => rpcOf(f.db) }),
    createIdentity: () => ({
      caller: () => Promise.resolve({ person: f.person, proof: callers.check.proof, current: callers.current }),
      person: vi.fn(), sites: vi.fn(), bindInvocation: vi.fn(), forward: vi.fn(),
    }),
    internalSecret, platformBinding: () => ({ fetch: delegated }), codeIo: () => config,
  });
  return { files, config, run, codeFetch, contentFetch, delegated, sql, id };
}

describe('operator GC across independent API and platform storage grants', () => {
  it.each([0, 587])('uses a bounded number of reads with %i other projects', async (extra) => {
    const f = await setup(extra);
    const before = new Map(f.files);
    const result = await (await f.run({ dryRun: true, referenceProjects: [] }))?.json();
    expect(result.summary).toMatchObject({ projectsScanned: extra + 1, incompleteBindings: 1, totalDeleteObjects: 4, deletedObjects: 0 });
    expect(result.projects.find((item: IProjectRecord) => item.subdomain === 'project').keptPaletteReleases).toContain('kit@1.0.0');
    expect(f.sql.prepare).toHaveBeenCalledTimes(14);
    expect(f.codeFetch.mock.calls.length).toBeLessThanOrEqual(5);
    expect(f.contentFetch.mock.calls.length).toBeLessThanOrEqual(3);
    expect(f.files).toEqual(before);
    expect(JSON.stringify(result)).not.toContain('fixture-only');
    const applied = await (await f.run({ apply: true, project: 'project' }))?.json();
    expect(applied.summary).toMatchObject({ projectsScanned: 1, deletedObjects: 4, incompleteBindings: 1 });
    expect(f.files.has('private/projects/project/' + stale)).toBe(false);
    expect(f.files.has('private/projects/platform/' + stale)).toBe(true);
    expect(f.files.has('private/projects/project/' + current)).toBe(true);
    expect(f.files.has('private/projects/project/' + referenced)).toBe(true);
    expect(f.files.has('content/projects/' + f.id + '/' + orphan)).toBe(false);
  });

  it('refuses another owner’s prefix before delegating or deleting anything', async () => {
    const f = await setup();
    const before = new Map(f.files);
    const target = f.config.target;
    f.config.target = (project) => target({ ...project, subdomain: 'platform' });
    await expect(f.run({ apply: true })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(f.files).toEqual(before);
    expect(f.delegated).not.toHaveBeenCalled();
  });

  it('refuses to delete code without trustworthy content marks', async () => {
    const f = await setup();
    f.delegated.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(f.run({ apply: true })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.files.has('private/projects/project/' + stale)).toBe(true);
  });
});
