// Deleting an entity on an S3 store: there are no folders there, only keys under a prefix — the
// folder path answers 204 for nothing, so the transport then lists what is left under it and
// deletes each object. The bug this pins: a single DELETE of the folder path answered 204 (a
// missing key) and the page stayed, every file of it, in the production store.
import { describe, expect, it } from 'vitest';
import { DevContentTransport } from '../../content/src/transport';
import type { IStoreConnector } from '../../provider/src/model';

const provider: IStoreConnector = {
  name: 'project-content',
  store: 'content',
  intent: 'read-write',
  connector: {
    transport: 's3',
    endpoint: 'https://account.r2.example/',
    bucket: 'projects',
    prefix: 'projects/p1/',
    credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
  },
};

/** an S3 in miniature: a key set, a listing by prefix, deletes that answer 204 even for a missing key */
function fakeS3(keys: Set<string>) {
  const deleted: string[] = [];
  const answer = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const key = decodeURIComponent(url.pathname.replace(/^\/projects\//, ''));
    if (method === 'DELETE') {
      deleted.push(key);
      keys.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const contents = [...keys].filter((k) => k.startsWith(prefix)).sort()
        .map((k) => `<Contents><Key>${k}</Key><Size>1</Size><ETag>"e"</ETag></Contents>`).join('');
      return new Response(`<ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    return new Response('nope', { status: 404 });
  };
  const fetchImpl: typeof fetch = (input, init) => Promise.resolve(answer(input, init));
  return { fetchImpl, deleted };
}

describe('content transport: deleting on an S3 store', () => {
  it('an entity folder: the folder path first (nothing, on S3), then every object under it; a neighbour stays', async () => {
    const keys = new Set([
      'projects/p1/pages/aaa/page.json',
      'projects/p1/pages/aaa/versions/1.json',
      'projects/p1/pages/aaa/drafts/d1.json',
      'projects/p1/pages/aaab/page.json',
      'projects/p1/pages/published/%2Faaa~aaa~1',
    ]);
    const s3 = fakeS3(keys);
    const realFetch = globalThis.fetch;
    globalThis.fetch = s3.fetchImpl;
    try {
      const transport = new DevContentTransport('https://unused.example', [provider]);
      await transport.delete('pages/aaa');
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(s3.deleted).toEqual([
      'projects/p1/pages/aaa',
      'projects/p1/pages/aaa/drafts/d1.json',
      'projects/p1/pages/aaa/page.json',
      'projects/p1/pages/aaa/versions/1.json',
    ]);
    expect([...keys].sort(), 'the neighbour and the markers are untouched').toEqual([
      'projects/p1/pages/aaab/page.json',
      'projects/p1/pages/published/%2Faaa~aaa~1',
    ]);
  });

  it('a draft file goes alone — no listing for a file path', async () => {
    const keys = new Set(['projects/p1/pages/aaa/drafts/d1.json', 'projects/p1/pages/aaa/drafts/d2.json']);
    const s3 = fakeS3(keys);
    const realFetch = globalThis.fetch;
    globalThis.fetch = s3.fetchImpl;
    try {
      const transport = new DevContentTransport('https://unused.example', [provider]);
      await transport.delete('pages/aaa/drafts/d1.json');
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(s3.deleted).toEqual(['projects/p1/pages/aaa/drafts/d1.json']);
    expect([...keys]).toEqual(['projects/p1/pages/aaa/drafts/d2.json']);
  });
});
