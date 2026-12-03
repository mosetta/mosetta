// The API checks a signed pass and its current project permissions before running actions.
// The target comes from the address and registry; actions receive bounded caller metadata
// and the selected target's stores, with credentials and incoming routing headers removed.
import { describe, expect, it, vi } from 'vitest';
import { apiIdentityFixture } from './apiIdentityFixture';
import { ApiConfigError, ApiModules, paletteTarget, parsePaletteTemplate, parsePublishTargets, serveApi } from '../../host-platform/src/platform';
import type { IStoreConnector } from '../../stores/src/stores';
import type { IApiHost } from '../../host-platform/src/platform';
import { parseTar } from '../../tar/src/tar.mjs';
import { threeTierResponseFor } from '../catalogFixture';

const s3 = (store: string, prefix: string) => ({
  name: store, store, intent: 'read-write',
  connector: { transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: store === 'public-code' ? 'cdn' : 'private', prefix, credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' } },
});
const TARGETS = JSON.stringify({
  platform: { providers: [s3('public-code', 'projects/platform/'), s3('private-code', 'projects/platform/')], requireClean: true },
  lab: { providers: [s3('public-code', 'projects/lab/'), s3('private-code', 'projects/lab/')] },
  palettes: { providers: [s3('public-code', 'projects/{subdomain}/'), s3('private-code', 'projects/{subdomain}/')] },
});

describe('publish targets', () => {
  it('each a pair of writable stores, granted to actions by <target>:<store>; who publishes there is no part of the secret', () => {
    const targets = parsePublishTargets(TARGETS);
    expect([...targets.keys()]).toEqual(['platform', 'lab']);
    expect(targets.get('platform')).toMatchObject({ requireClean: true });
    expect(targets.get('platform')).not.toHaveProperty('publishers');
    expect(targets.get('lab')!.requireClean).toBe(false);
    expect([...targets.values()].flatMap((target) => target.providers).map((p) => p.name)).toEqual(['platform:public-code', 'platform:private-code', 'lab:public-code', 'lab:private-code']);
    expect(parsePublishTargets(undefined).size).toBe(0);
  });

  it('the palettes\' template is no target: a palette\'s stores are made from it for its brand', () => {
    const template = parsePaletteTemplate(TARGETS)!;
    expect(parsePublishTargets(TARGETS).has('palettes')).toBe(false);
    const target = paletteTarget(template, 'acme');
    expect(target).toMatchObject({ name: 'palettes/acme', palette: 'acme', requireClean: false });
    expect(target.providers.map((p) => [p.name, (p.connector as { prefix?: string }).prefix])).toEqual([
      ['palettes/acme:public-code', 'projects/acme/'],
      ['palettes/acme:private-code', 'projects/acme/'],
    ]);
    expect(parsePaletteTemplate(JSON.stringify({ platform: {} })), 'none: no palettes here').toBeNull();
    expect(() => parsePaletteTemplate(JSON.stringify({ palettes: { providers: [s3('public-code', 'p/'), s3('private-code', 'p/')] } })), 'no place for the subdomain').toThrow(ApiConfigError);
    expect(() => parsePaletteTemplate(JSON.stringify({ palettes: { providers: [s3('public-code', 'projects/{subdomain}/')] } })), 'one store').toThrow(ApiConfigError);
  });

  it('a half-described target stops the API from starting', () => {
    const one = (entry: unknown) => () => parsePublishTargets(JSON.stringify({ platform: entry }));
    expect(one({ providers: [s3('public-code', 'p/')] }), 'no private store').toThrow(ApiConfigError);
    expect(one({ providers: [{ ...s3('public-code', 'p/'), intent: 'read' }, s3('private-code', 'p/')] }), 'read only').toThrow(ApiConfigError);
    expect(() => parsePublishTargets(JSON.stringify({ 'Bad Name': {} }))).toThrow(ApiConfigError);
    expect(() => parsePublishTargets('{')).toThrow(ApiConfigError);
  });
});

describe('the API\'s modules', () => {
  it('a server module of the API at its newest version; other namespaces and kinds are not it', async () => {
    const catalog = [
      { id: '@mosetta/api@0.0.9/code/server', reference: { namespace: '@mosetta/api', type: 'server', name: 'code', version: '0.0.9' } },
      { id: '@mosetta/api@0.0.10/code/server', reference: { namespace: '@mosetta/api', type: 'server', name: 'code', version: '0.0.10' } },
      { id: 'other@9.9.9/code/server', reference: { namespace: 'other', type: 'server', name: 'code', version: '9.9.9' } },
      { id: '@mosetta/api@0.0.10/code/component', reference: { namespace: '@mosetta/api', type: 'component', name: 'code', version: '0.0.10' } },
    ];
    const fetchImpl: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(threeTierResponseFor(url.pathname.replace(/^\/projects\/api\//, ''), catalog));
    };
    const own = [{ name: 'api-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/projects/api/' } }] as const;
    const modules = new ApiModules(own, '@mosetta/api', fetchImpl);
    expect(await modules.fullIdOf('code')).toBe('@mosetta/api@0.0.10/code/server');
    expect(await modules.fullIdOf('nope')).toBeNull();
  });

  it('ranks stable over prerelease and follows SemVer 2.0.0 prerelease precedence', async () => {
    const catalog = [
      { id: '@acme/api@1.0.0-rc.1/forms/pay/server' },
      { id: '@acme/api@1.0.0/forms/pay/server' },
      { id: '@acme/api@1.0.0-alpha.1/billing/server' },
      { id: '@acme/api@1.0.0-beta.1/billing/server' },
      { id: '@acme/api@1.0.0-1/numeric/server' },
      { id: '@acme/api@1.0.0-alpha/numeric/server' },
      { id: '@acme/api@1.0.0-alpha.2/dotnum/server' },
      { id: '@acme/api@1.0.0-alpha.10/dotnum/server' },
    ];
    const fetchImpl: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const rel = url.pathname.replace(/^\/projects\/api\//, '');
      if (rel === 'index.json') return Promise.resolve(Response.json({ version: 1, palettes: { '@acme/api': { latest: '1.0.0', versions: ['1.0.0'] } } }));
      if (rel === '@acme/api@1.0.0/manifest.json') return Promise.resolve(Response.json({ version: 1, pkg: '@acme/api', release: '1.0.0', entities: catalog }));
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const own = [{ name: 'api-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/projects/api/' } }] as const;
    const modules = new ApiModules(own, '@acme/api', fetchImpl);
    expect(await modules.fullIdOf('forms/pay')).toBe('@acme/api@1.0.0/forms/pay/server');
    expect(await modules.fullIdOf('billing')).toBe('@acme/api@1.0.0-beta.1/billing/server');
    expect(await modules.fullIdOf('numeric')).toBe('@acme/api@1.0.0-alpha/numeric/server');
    expect(await modules.fullIdOf('dotnum')).toBe('@acme/api@1.0.0-alpha.10/dotnum/server');
  });
});

describe('serving the API', () => {
  async function api() {
    const authority = await apiIdentityFixture();
    const { registry, cabinet } = authority;
    const { token, tokenId } = await authority.issue(authority.octocat);
    const { token: bobs } = await authority.issue(authority.bob);
    const { token: eves } = await authority.issue(authority.eve);
    const ran: Request[] = [];
    const granted: (readonly IStoreConnector[] | undefined)[] = [];
    const made: string[] = [];
    const template = parsePaletteTemplate(TARGETS)!;
    // octocat owns the platform's own project; bob is a member of the project whose namespace is acme
    const host: Omit<IApiHost, 'identity'> = {
      registry,
      cabinetProjectId: cabinet.id,
      operatorPermission: '@mosetta/cabinet.operate',
      targets: parsePublishTargets(TARGETS),
      captureTarget: () => Promise.resolve(),
      fullIdOf: (module) => Promise.resolve(module === 'code' || module === 'build' ? `@mosetta/api@0.0.1/${module}/server` : null),
      run: (request, grants) => {
        ran.push(request);
        granted.push(grants?.target.providers);
        return Promise.resolve(new Response('{"ok":true}'));
      },
      paletteTarget: async (brand) => await registry.byNamespace(brand) ? paletteTarget(template, brand) : null,
      ensurePalette: (brand) => {
        made.push(brand);
        return Promise.resolve(true);
      },
    };
    const serving = (request: Request, overrides: Partial<IApiHost> = {}) => serveApi(request, { ...host, ...overrides, identity: authority.identity(request) });
    const call = (path: string, init: RequestInit = {}) => serving(new Request(`https://api.mosetta.org${path}`, { method: 'POST', ...init }));
    return { authority, host, serving, token, tokenId, bobs, eves, ran, granted, made, call };
  }

  it('a project\'s palette: its members publish, its private operation bound to that target, made on its first release', async () => {
    const { call, token, bobs, ran, granted, made } = await api();
    const asBob = { headers: { authorization: `Bearer ${bobs}` } };
    expect((await call('/v1/code/palettes/acme/plan', { headers: { authorization: `Bearer ${token}` } })).status, 'octocat is no member').toBe(403);
    expect((await call('/v1/code/palettes/nobody/plan', asBob)).status, 'no project of that namespace').toBe(404);
    expect((await call('/v1/code/palettes/acme/plan', asBob)).status).toBe(200);
    expect(made, 'a plan makes nothing').toEqual([]);
    expect(granted[0]?.map((g) => g.name)).toEqual(['palettes/acme:public-code', 'palettes/acme:private-code']);
    expect(JSON.parse(ran[0].headers.get('x-mosetta-publish-target') ?? '{}')).toMatchObject({ name: 'palettes/acme', palette: 'acme', requireClean: false });
    expect((await call('/v1/code/palettes/acme/push', asBob)).status).toBe(200);
    expect(made, 'a push makes it').toEqual(['acme']);
    expect((await call('/v1/code/platform/plan', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(granted.at(-1)?.map((grant) => grant.name), 'only the selected platform target').toEqual(['platform:public-code', 'platform:private-code']);
  });

  it('an edit-only program stays inside its palette and never gains its Owner human\'s release authority', async () => {
    const { call, authority } = await api();
    const { token } = await authority.issue(authority.bob, [{ projectId: authority.acme.id, permission: 'code.edit', scopeId: '*' }]);
    const as = { headers: { authorization: `Bearer ${token}` } };
    expect((await call('/v1/palettes/acme/sources', { ...as, method: 'GET' })).status).toBe(501);
    expect((await call('/v1/builds/palettes/acme', as)).status).toBe(501);
    for (const path of ['/v1/code/palettes/acme/plan', '/v1/code/palettes/acme/push', '/v1/code/lab/plan']) {
      const res = await call(path, as);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
    const foreign = await authority.create('other', authority.bob);
    expect(foreign.id).not.toBe(authority.acme.id);
    expect((await call('/v1/palettes/other/sources', { ...as, method: 'GET' })).status, 'a new human project cannot expand the frozen program floor').toBe(403);
    const releaser = await authority.issue(authority.bob, [{ projectId: authority.acme.id, permission: 'code.release', scopeId: '*' }]);
    const releaseOnly = { headers: { authorization: `Bearer ${releaser.token}` } };
    expect((await call('/v1/code/palettes/acme/plan', releaseOnly)).status).toBe(200);
    expect((await call('/v1/palettes/acme/sources', { ...releaseOnly, method: 'GET' })).status, 'release grants no source read').toBe(403);
  });

  it('a platform token is needed, and a live one', async () => {
    const { call } = await api();
    const none = await call('/v1/code/platform/plan');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Bearer');
    expect((await call('/v1/code/platform/plan', { headers: { authorization: 'Bearer mst_unknown' } })).status).toBe(401);
    expect((await call('/v1/code/platform/plan', { headers: { cookie: 'mosetta-session=anything' } })).status, 'a cookie is no identity here').toBe(401);
  });

  it('the platform\'s own targets require current cabinet and code permissions before the API\'s code runs', async () => {
    const { serving, call, token, bobs, ran } = await api();
    expect((await call('/v1/code/elsewhere/plan', { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    expect((await call('/v1/code/platform/plan', { headers: { authorization: `Bearer ${bobs}` } })).status, 'bob does not publish the platform').toBe(403);
    expect((await call('/v1/code/lab/plan', { headers: { authorization: `Bearer ${bobs}` } })).status, 'nor any other target of the platform\'s own').toBe(403);
    expect((await call('/v1/code/lab/plan', { headers: { authorization: `Bearer ${token}` } })).status, 'its owner does every one').toBe(200);
    expect(ran).toHaveLength(1);
    // an installation with no project of its own: nobody publishes the platform's own code
    const ownerless = await serving(new Request('https://api.mosetta.org/v1/code/platform/plan', { method: 'POST', headers: { authorization: `Bearer ${token}` } }), { cabinetProjectId: null });
    expect(ownerless.status).toBe(403);
  });

  it('uses the configured cabinet project ID and never guesses the cabinet subdomain', async () => {
    const { serving, authority, token, ran } = await api();
    const guessed = vi.spyOn(authority.registry, 'bySubdomain').mockRejectedValue(new Error('A cabinet subdomain is not authority'));
    const request = () => new Request('https://api.mosetta.org/v1/code/platform/plan', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect((await serving(request())).status, 'actual-cabinet is configured by ID').toBe(200);
    expect((await serving(request(), { cabinetProjectId: 'unknown-project' })).status).toBe(403);
    expect((await serving(request(), { cabinetProjectId: authority.acme.id })).status, 'another project cannot supply cabinet authority').toBe(403);
    expect(guessed).not.toHaveBeenCalled();
    expect(ran).toHaveLength(1);
  });

  it('the action gets its own address and the host\'s word — not the token, not a cookie, not a forged header', async () => {
    const { call, token, tokenId, ran } = await api();
    const res = await call('/v1/code/platform/push', {
      headers: {
        authorization: `Bearer ${token}`,
        cookie: 'mosetta-session=x; other=y',
        'x-mosetta-identity': '{"via":"github","login":"mallory"}',
        'x-mosetta-publish-target': '{"name":"lab","requireClean":false}',
        'content-type': 'application/x-tar',
      },
      body: 'TAR',
    });
    expect(res.status).toBe(200);
    const inward = ran[0];
    expect(new URL(inward.url).pathname).toBe('/api/server-action/@mosetta/api@0.0.1/code/server/push');
    expect(inward.headers.get('authorization')).toBeNull();
    expect(inward.headers.get('cookie')).toBeNull();
    expect(JSON.parse(inward.headers.get('x-mosetta-identity')!)).toMatchObject({ id: 'u_octocat', via: 'github', login: 'octocat', kind: 'program' });
    expect(JSON.parse(inward.headers.get('x-mosetta-publish-target')!)).toEqual({ name: 'platform', requireClean: true, tokenId });
    expect(inward.headers.get('content-type')).toBe('application/x-tar');
    expect(await inward.text()).toBe('TAR');
  });

  it('a module that publishes nowhere (the build) requires @mosetta/cabinet.operate — no target is named to it', async () => {
    const { call, token, eves, ran } = await api();
    expect((await call('/v1/build/run', { headers: { authorization: `Bearer ${eves}` } })).status, 'eve publishes nowhere').toBe(403);
    expect((await call('/v1/nothing/run', { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    expect((await call('/v1/build/run', { headers: { authorization: `Bearer ${token}`, 'x-mosetta-publish-target': '{"name":"platform"}' }, body: 'TAR' })).status).toBe(200);
    const inward = ran[0];
    expect(new URL(inward.url).pathname).toBe('/api/server-action/@mosetta/api@0.0.1/build/server/run');
    expect(inward.headers.get('x-mosetta-publish-target'), 'a forged target goes').toBeNull();
    expect(JSON.parse(inward.headers.get('x-mosetta-identity')!)).toMatchObject({ id: 'u_octocat', via: 'github', login: 'octocat', kind: 'program' });
    expect(await inward.text()).toBe('TAR');
  });

  it('a build goes to the target\'s build container, for its publishers — the archive alone, no token, no cookie', async () => {
    const { host, serving, call, token, bobs, ran } = await api();
    const built: { name: string; request: Request }[] = [];
    const building = { ...host, build: (name: string, request: Request) => {
      built.push({ name, request });
      return Promise.resolve(new Response('TAR-OUT', { headers: { 'content-type': 'application/x-tar' } }));
    }, releasedOf: (target: { name: string }) => Promise.resolve(target.name === 'platform' ? ['deps/react@19.2.0'] : []) };
    const build = (path: string, headers: Record<string, string>) => serving(new Request(`https://api.mosetta.org${path}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie: 'a=b', ...headers }, body: 'ARCHIVE' }), building);
    expect((await build('/v1/builds/platform', {})).status, 'a token is needed').toBe(401);
    expect((await build('/v1/builds/platform', { authorization: `Bearer ${bobs}` })).status, 'bob does not publish the platform').toBe(403);
    expect((await build('/v1/builds/elsewhere', { authorization: `Bearer ${token}` })).status).toBe(404);
    const res = await build('/v1/builds/platform', { authorization: `Bearer ${token}` });
    expect(await res.text()).toBe('TAR-OUT');
    expect(built).toHaveLength(1);
    expect(built[0].name).toBe('platform');
    expect(built[0].request.url).toBe('http://builder/build');
    expect(built[0].request.headers.get('authorization')).toBeNull();
    expect(built[0].request.headers.get('cookie')).toBeNull();
    const sent = parseTar(new Uint8Array(await built[0].request.arrayBuffer()));
    expect(new TextDecoder().decode(sent.find((e) => e.name === 'archive.tar')!.data), 'the archive as it came').toBe('ARCHIVE');
    expect(JSON.parse(new TextDecoder().decode(sent.find((e) => e.name === 'released.json')!.data)), 'what the target holds').toEqual(['deps/react@19.2.0']);
    expect(ran, 'no server action runs for a build').toHaveLength(0);
    expect((await call('/v1/builds/platform', { headers: { authorization: `Bearer ${token}` } })).status, 'an API without containers').toBe(501);
  });

  it('only POST, only its addresses; an API not deployed says so', async () => {
    const { serving, call, token } = await api();
    expect((await call('/v1/code/platform/plan', { method: 'GET', headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await call('/anything')).status).toBe(404);
    const bare = await serving(new Request('https://api.mosetta.org/v1/code/platform/plan', { method: 'POST', headers: { authorization: `Bearer ${token}` } }), { fullIdOf: () => Promise.resolve(null) });
    expect(bare.status).toBe(503);
    expect((await serving(new Request('https://api.mosetta.org/'))).status).toBe(200);
  });
});
