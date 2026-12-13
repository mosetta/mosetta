import { describe, expect, it } from 'vitest';
import type { IProjectRecord } from '@mosetta/tenancy';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { createVpsSitePortabilityFor } from '../src/vpsSitePortability';

const project: IProjectRecord = {
  id: 'test-project',
  namespace: 'test-site',
  subdomain: 'test-site',
  status: 'active',
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/test-project/' },
  createdAt: '2026-12-13T00:00:00.000Z',
};
const namespace = `app-${project.id}`;

describe('VPS site archive app database transport', () => {
  it.each([
    {
      deployment: 'replica worker',
      primary: 'http://sqld-primary:8088',
      expectedUrl: 'http://sqld-primary:8088/dump',
      expectedNamespace: namespace,
    },
    {
      deployment: 'single node',
      primary: undefined,
      expectedUrl: `http://ns-router:8082/ns/${namespace}/dump`,
      expectedNamespace: null,
    },
  ])('reads an optional app dump from the correct namespace on a $deployment', async ({ primary, expectedUrl, expectedNamespace }) => {
    const config = resolveVpsConfig({
      SQLD_URL: 'http://sqld:8080',
      SQLD_PRIMARY_URL: primary,
      SQLD_NAMESPACE_URL: 'http://ns-router:8082',
      SQLD_NAMESPACE_MODE: 'path',
      S3_INTERNAL_ENDPOINT: 'http://garage:3900',
      S3_ACCESS_KEY_ID: 'test-key',
      S3_SECRET_ACCESS_KEY: 'test-secret',
    });
    const dumps: { url: string; namespace: string | null }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname === '/v2/pipeline') {
        const { requests } = await request.json() as { requests: { type: 'execute' | 'close' }[] };
        const result = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
        return Response.json({
          baton: null,
          base_url: null,
          results: requests.map(({ type }) => ({ type: 'ok', response: type === 'close' ? { type } : { type, result } })),
        });
      }
      if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
        return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
      }
      if (request.method === 'GET' && url.pathname.endsWith('/dump')) {
        const askedNamespace = request.headers.get('x-namespace');
        dumps.push({ url: request.url, namespace: askedNamespace });
        const error = request.url === expectedUrl && askedNamespace === expectedNamespace
          ? `Namespace \`${namespace}\` doesn't exist`
          : 'Requested namespace not found in the replica';
        return Response.json({ error }, { status: 404 });
      }
      throw new Error(`Unexpected export request ${request.method} ${request.url}`);
    };

    const source = createVpsSitePortabilityFor({ config, fetchImpl })(project);
    if (!source) throw new Error('Test fixture did not enable site portability');
    const archive = await source.exportSite();
    expect(dumps).toEqual([{ url: expectedUrl, namespace: expectedNamespace }]);
    expect(archive.filename).toBe('test-site.mosetta-site.tar.gz');
    expect(new Uint8Array(await new Response(archive.archiveStream).arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
  });
});
