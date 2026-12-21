import { afterEach, describe, expect, it, vi } from 'vitest';
import { serveDev } from '../../dev-runtime/src/devServer';
import { authorizeDevRequest, registryOf } from '../../dev-runtime/src/devServerAuth';
import { serveObject, stateFor } from '../../dev-runtime/src/devServerStorage';
import { createDevSecrets } from '../../dev-runtime/src/devSecrets';
import { FactoryGate } from '../../server/src/FactoryGate';
import { signRequest } from '../../stores/src/stores';

const ORIGIN = 'https://dev.test';
const DRAFT = '/__mosetta__/content/pages/article/drafts/d-000001.json';
const ALIAS = '/__mosetta__/%63ontent/pages/article/drafts/d-000001.json';
const read = { accessKeyId: 'offline-read', secretAccessKey: 'offline-read-secret' };
const write = { accessKeyId: 'offline-write', secretAccessKey: 'offline-write-secret' };

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const draftReads: string[] = [];
  const privateArtifacts: string[] = [];
  const writes: string[] = [];
  const diskReads: string[] = [];
  const documents = new Map<string, unknown>([
    ['/article/page.json', { live: 1, versions: { 1: 'published' } }],
    ['/article/versions/1.json', { pattern: '/', content: 'Published article' }],
    ['/article/drafts/d-000001.json', { seq: 1, content: 'Private draft fixture' }],
  ]);
  const files = new Map([
    ['/current/private/acme@1.0.0/secret/secret.server.mjs', 'private artifact fixture'],
    ['/current/public/assets/logo%wide.png', 'public percent filename'],
    ['/current/public/assets/лого.svg', 'public Unicode asset'],
    ['/current/public/assets/скрипт.js', 'public Unicode script'],
    ['/current/private/assets/скрипт.js.map', 'private source map fixture'],
    ['/current/content-public/prefabs/card/1.json', 'published prefab artifact'],
  ]);
  const env = {
    DEFAULT_PROVIDER_ORIGIN: ORIGIN + '/',
    PROVIDERS: JSON.stringify([read, write].map((credentials, index) => ({ name: 'content', store: 'content', intent: index ? 'read-write' : 'read',
      connector: { transport: 's3', endpoint: ORIGIN + '/__mosetta_s3__/', bucket: 'content', credentials } }))),
    PAGES: { fetch: async (input: string | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.includes('/drafts/')) draftReads.push(path);
      if (request.method === 'PUT') {
        writes.push(path); documents.set(path, await request.json()); return new Response('saved');
      }
      if (path === '/') return Response.json([{ name: 'article', type: 'directory' }]);
      return documents.has(path) ? Response.json(documents.get(path)) : new Response(null, { status: 404 });
    } },
    FILES: { fetch: (input: string | Request) => {
      // A disk binding receives the URL's decoded filename once. The URL parser has already
      // normalized an unescaped %2e%2e, so outgoing file segments must protect literal escapes.
      const path = decodeURIComponent(new URL(typeof input === 'string' ? input : input.url).pathname);
      diskReads.push(path);
      const body = files.get(path);
      if (body !== undefined && path.startsWith('/current/private/')) privateArtifacts.push(path);
      return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: { 'content-type': 'application/octet-stream' } }));
    } },
  };
  // Unrelated site rendering is outside this HTTP-provider boundary suite and never uses network.
  vi.spyOn(FactoryGate.prototype, 'fetch').mockResolvedValue(new Response('public route fallback', { status: 404 }));
  const call = (path: string, method = 'GET', body?: string) => serveDev(new Request(ORIGIN + path, { method, ...(body ? { body } : {}) }), env);
  const signed = async (path: string, credentials = read, method = 'GET', body?: string) => {
    const url = ORIGIN + path;
    const headers = await signRequest({ method, url, credentials, body });
    return serveDev(new Request(url, { method, headers: { ...headers }, ...(body ? { body } : {}) }), env);
  };
  return { env, call, signed, draftReads, privateArtifacts, writes, diskReads };
}

describe('one canonical dev provider path for authorization and dispatch', () => {
  it.each([DRAFT, ALIAS, '/__mosetta__%2fcontent/pages/article/drafts/d-000001.json',
    '/%70rivate/acme@1.0.0/secret/secret.server.mjs', '/__mosetta_s3__/%63ontent/pages/article/drafts/d-000001.json',
    '/%5f_mosetta_s3__/private-code/acme@1.0.0/secret/secret.server.mjs'])('requires the private signature before dispatch or disk access: %s', async (path) => {
    const f = fixture();
    expect((await f.call(path)).status).toBe(403);
    expect(f.draftReads).toEqual([]);
    expect(f.privateArtifacts).toEqual([]);
    expect(f.diskReads).toEqual([]);
  });

  it('verifies the original signed URI while dispatching the same decoded private path', async () => {
    const f = fixture();
    const response = await f.signed(ALIAS);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ seq: 1, content: 'Private draft fixture' });
    expect(f.draftReads).toEqual(['/article/drafts/d-000001.json']);
    const privateCode = await f.signed('/%70rivate/acme@1.0.0/secret/secret.server.mjs');
    expect(privateCode.status).toBe(200);
    expect(await privateCode.text()).toBe('private artifact fixture');
  });

  it('denies raw draft writes for encoded paths even with a valid WRITE signature', async () => {
    const f = fixture();
    const body = JSON.stringify({ seq: 2, content: 'Signed update' });
    expect((await f.signed(ALIAS, read, 'PUT', body)).status).toBe(403);
    expect(f.writes).toEqual([]);
    expect(f.draftReads).toEqual([]);
    expect((await f.signed(ALIAS, write, 'PUT', body)).status).toBe(403);
    expect(f.writes).toEqual([]);
    expect(f.draftReads).toEqual([]);
  });

  it.each(['/%', '/private/%GG/file', '/__mosetta__/%E0%A4%A', '/assets/%00file', '/assets/%5c..%5cprivate'])('rejects malformed or unsafe decoded paths before authorization/dispatch: %s', async (path) => {
    const f = fixture();
    expect((await f.call(path)).status).toBe(400);
    expect(f.draftReads).toEqual([]);
    expect(f.diskReads).toEqual([]);
  });

  it('does not decode a residual escape into another private route or let a later disk URL normalize traversal', async () => {
    const f = fixture();
    for (const path of ['/__mosetta__/%2563ontent/pages/article/drafts/d-000001.json', '/%2570rivate/acme@1.0.0/secret/secret.server.mjs',
      '/%252e%252e/private/acme@1.0.0/secret/secret.server.mjs', '/assets/%252e%252e/%252e%252e/private/acme@1.0.0/secret/secret.server.mjs']) {
      expect((await f.call(path)).status, path).toBe(404);
    }
    expect(f.draftReads).toEqual([]);
    expect(f.privateArtifacts).toEqual([]);
    expect(f.diskReads).not.toContain('/current/private/acme@1.0.0/secret/secret.server.mjs');
    expect(f.writes).toEqual([]);
  });

  it('preserves public published documents, prefab artifacts, Unicode and literal-percent asset filenames', async () => {
    const f = fixture();
    const published = await f.call('/__mosetta__/pages/article/1.json');
    expect(published.status).toBe(200);
    expect(await published.json()).toEqual({ pattern: '/', content: 'Published article' });
    expect(await (await f.call('/__mosetta__/prefabs/card/1.json')).text()).toBe('published prefab artifact');
    expect(await (await f.call('/assets/logo%25wide.png')).text()).toBe('public percent filename');
    expect(await (await f.call('/assets/%D0%BB%D0%BE%D0%B3%D0%BE.svg')).text()).toBe('public Unicode asset');
    expect(f.draftReads).toEqual([]);
    expect(f.privateArtifacts).toEqual([]);
  });

  it('preserves signed S3 listing query keys whose published marker names contain a literal encoded route', async () => {
    const f = fixture();
    const response = await f.signed('/__mosetta_s3__/content/?prefix=pages%2Fpublished%2F');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ Contents: [{ Key: 'pages/published/%2F~article~1' }] });
    expect(f.draftReads).toEqual([]);
  });

  it('keeps a Unicode public script source-map URL encoded for headers and the next request', async () => {
    const f = fixture();
    const response = await f.call('/assets/' + encodeURIComponent('скрипт.js'));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('public Unicode script');
    expect(response.headers.get('SourceMap')).toBe('/private/assets/' + encodeURIComponent('скрипт.js') + '.map');
    expect(f.draftReads).toEqual([]);
  });
});

describe('dev access rules', () => {
  it('keeps localhost exceptions limited to status and unlocked source maps', async () => {
    const { env } = fixture();
    const authorize = (origin: string, reqPath: string, method = 'GET') => {
      const url = new URL(reqPath, origin);
      return authorizeDevRequest(new Request(url, { method }), url, { env, reqPath, state: stateFor(env) });
    };
    vi.stubEnv('SOURCE_MAP_TOKEN', undefined);
    const local = 'http://127.0.0.1';
    try {
      for (const path of ['/private/app.js.map', '/__mosetta_dev__/status.json']) {
        expect(await authorize(local, path)).toBeNull();
        expect((await authorize(ORIGIN, path))?.status).toBe(403);
      }
      vi.stubEnv('SOURCE_MAP_TOKEN', 'fixture-token');
      expect((await authorize(local, '/private/app.js.map'))?.status).toBe(403);
      const asset = '/__mosetta_s3__/public-code/a.js';
      expect(await authorize(local, asset)).toBeNull();
      expect((await authorize(local, asset, 'PUT'))?.status).toBe(403);
      expect((await authorize(local, '/__mosetta_s3__/content/pages/a'))?.status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('ignores malformed provider data and credentials outside the local S3 route', () => {
    const { env } = fixture();
    const state = stateFor(env);
    const local = registryOf(env, state);
    expect(local.keys.get(write.accessKeyId)).toEqual({ secret: write.secretAccessKey, write: true });
    env.PROVIDERS = env.PROVIDERS.replaceAll(ORIGIN + '/__mosetta_s3__/', 'https://store.example/other/');
    expect(registryOf(env, state).keys.size).toBe(0);
    env.PROVIDERS = '{bad';
    expect(registryOf(env, state).keys.size).toBe(0);
  });

  it('sets MIME, ETag and CORS headers on disk-backed assets', async () => {
    const env = {
      FILES: { fetch: () => Promise.resolve(new Response('asset', { headers: { 'last-modified': 'Mon', 'content-length': '5' } })) },
    };
    for (const [file, type] of [['app.mjs', 'text/javascript; charset=utf-8'], ['unknown.bin', 'application/octet-stream']]) {
      const response = await serveObject(env, 'public/' + file, {
        request: new Request(ORIGIN + '/' + file),
        extraHeaders: { 'x-test': '1' },
      });
      expect(response?.headers.get('etag')).toBe('"Mon-5"');
      expect(response?.headers.get('content-type')).toBe(type);
      expect(response?.headers.get('access-control-allow-origin')).toBe('*');
      expect(response?.headers.get('x-test')).toBe('1');
    }
  });

  it('distinguishes missing secrets from unreadable or malformed JSON', async () => {
    const reader = (status: number) => createDevSecrets({ fetch: () => Promise.resolve(new Response('{bad', { status })) });
    expect(await createDevSecrets(undefined).get('VALID_NAME')).toBeNull();
    expect(await reader(404).get('VALID_NAME')).toBeNull();
    await expect(reader(500).get('VALID_NAME')).rejects.toMatchObject({ code: 'SECRETS_READ_FAILED', status: 500 });
    await expect(reader(200).get('VALID_NAME')).rejects.toMatchObject({ code: 'SECRETS_INVALID_JSON', parentError: expect.any(Error) });
  });
});
