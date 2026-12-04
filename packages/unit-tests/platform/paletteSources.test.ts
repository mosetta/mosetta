// A palette's sources on the platform: a line of snapshots committed at a conditional head, files by
// their hash; a new palette's template on the platform's framework; the version a release takes;
// and the API's routes — read, write over the snapshot read, release through the build container
// and the same push `mosetta push` makes.
import { describe, expect, it } from 'vitest';
import { discoverTilesIn } from '../../build/src/discovery.mjs';
import { filesOf, readHead, readSnapshot, sourcePathIssue, writeSnapshot } from '../../host-platform/src/palettes';
import type { ISourceStore } from '../../host-platform/src/palettes';
import { frameworkVersionsOf, nextVersion, paletteTemplate, pushBodyOf, versionOf, withVersion } from '../../host-platform/src/palettes';
import { paletteTarget, parsePaletteTemplate, serveApi } from '../../host-platform/src/platform';
import type { IApiHost } from '../../host-platform/src/platform';
import { apiIdentityFixture } from './apiIdentityFixture';
import { parseTar, writeTar } from '../../tar/src/tar.mjs';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** a store that keeps write conditions, as R2 does */
function memoryStore(): ISourceStore & { objects: Map<string, { body: Uint8Array; etag: string }> } {
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  let seq = 0;
  return {
    objects,
    get(key) {
      const held = objects.get(key);
      return Promise.resolve(held ? new Response(held.body.slice(), { headers: { etag: held.etag } }) : new Response(null, { status: 404 }));
    },
    put(key, body, meta = {}) {
      const held = objects.get(key);
      if ((meta.ifNoneMatch === '*' && held) || (meta.ifMatch && held?.etag !== meta.ifMatch)) return Promise.resolve(new Response(null, { status: 412 }));
      const etag = `"${++seq}"`;
      objects.set(key, { body: typeof body === 'string' ? encoder.encode(body) : body, etag });
      return Promise.resolve(new Response(null, { status: 200, headers: { etag } }));
    },
  };
}

const TEMPLATE = { 'package.json': '{"name":"acme","version":"0.0.1"}\n', 'tsconfig.json': '{"compilerOptions":{"strict":true}}\n' };
const CARD = 'export default \'card\';\n';

describe('palette sources: snapshots', () => {
  it('the first snapshot is the template with the change; the next goes over it; files lie once by their hash', async () => {
    const store = memoryStore();
    expect(await readHead(store)).toBeNull();
    const first = await writeSnapshot(store, { base: null, write: { 'tiles/card/card.component.tsx': CARD }, by: 'test:a', start: TEMPLATE, now: new Date('2026-10-22T10:00:00Z') });
    if (!first.ok) throw new Error(first.message);
    expect(first.snapshot).toMatchObject({ n: 1, base: null, by: 'test:a', at: '2026-10-22T10:00:00.000Z' });
    expect(await filesOf(store, first.snapshot)).toEqual({ ...TEMPLATE, 'tiles/card/card.component.tsx': CARD });
    const second = await writeSnapshot(store, { base: 1, write: { 'tiles/card/card.component.tsx': 'export default \'card 2\';\n' }, remove: ['tsconfig.json'], by: 'test:b' });
    if (!second.ok) throw new Error(second.message);
    expect(second.snapshot).toMatchObject({ n: 2, base: 1 });
    expect(Object.keys(second.snapshot.files)).toEqual(['package.json', 'tiles/card/card.component.tsx']);
    expect((await readSnapshot(store, 1))?.files['tsconfig.json'], 'the first is kept as it was').toBe(first.snapshot.files['tsconfig.json']);
    expect((await readHead(store))?.snapshot.n).toBe(2);
    expect([...store.objects.keys()].filter((k) => k.startsWith('sources/blobs/')), 'four files: the template\'s two, the card twice').toHaveLength(4);
  });

  it('a write over a snapshot that is no longer the head is refused — so is one of two racing over the same', async () => {
    const store = memoryStore();
    await writeSnapshot(store, { base: null, by: 'test:a', start: TEMPLATE });
    expect(await writeSnapshot(store, { base: null, by: 'test:b', write: { 'a.txt': 'x' } })).toMatchObject({ ok: false, code: 'BASE_MOVED', head: 1 });
    const raced = await Promise.all([
      writeSnapshot(store, { base: 1, by: 'test:a', write: { 'a.txt': 'from a' } }),
      writeSnapshot(store, { base: 1, by: 'test:b', write: { 'b.txt': 'from b' } }),
    ]);
    expect(raced.filter((r) => r.ok)).toHaveLength(1);
    expect(raced.find((r) => !r.ok)).toMatchObject({ code: 'BASE_MOVED' });
    expect((await readHead(store))?.snapshot.n).toBe(2);
    const winner = raced.find((r) => r.ok);
    expect(await writeSnapshot(store, { base: 2, by: 'test:c' })).toMatchObject({ ok: true });
    expect(await readSnapshot(store, 2)).toEqual(winner?.snapshot);
  });

  it.each([false, true])('retries an interrupted archive before moving the head (archive landed: %s)', async (landed) => {
    const memory = memoryStore();
    const first = await writeSnapshot(memory, { base: null, by: 'test:a', start: TEMPLATE });
    if (!first.ok) throw new Error(first.message);
    memory.objects.delete('sources/snapshots/1.json');
    const store: ISourceStore = {
      get: memory.get,
      async put(key, body, meta) {
        if (key !== 'sources/snapshots/1.json') return memory.put(key, body, meta);
        if (landed) await memory.put(key, body, meta);
        return new Response(null, { status: 503 });
      },
    };
    await expect(writeSnapshot(store, { base: 1, by: 'test:b' })).rejects.toThrow('palette sources');
    expect(await readSnapshot(memory, 1)).toEqual(first.snapshot);
    expect((await readHead(memory))?.snapshot.n).toBe(1);
    expect(await writeSnapshot(memory, { base: 1, by: 'test:b' })).toMatchObject({ ok: true });
    expect(await readSnapshot(memory, 1)).toEqual(first.snapshot);
  });

  it('only a palette\'s text files go in', async () => {
    const store = memoryStore();
    for (const path of ['../x', '/abs', 'node_modules/x/i.js', 'dist/a.js', 'a//b', 'a\\b']) {
      expect(await writeSnapshot(store, { base: null, by: 't', write: { [path]: 'x' } }), path).toMatchObject({ ok: false, code: 'BAD_SOURCES' });
    }
    expect(await writeSnapshot(store, { base: null, by: 't', write: { 'a.txt': 42 as unknown as string } })).toMatchObject({ ok: false, code: 'BAD_SOURCES' });
    expect(sourcePathIssue('tiles/card/card.component.tsx')).toBeNull();
    expect(await readHead(store), 'nothing was committed').toBeNull();
  });
});

describe('palette release: the pieces', () => {
  const ids = [
    'deps/@mosetta/react@0.0.8',
    'deps/@mosetta/react@0.0.9',
    'deps/react@19.2.0',
    '@mosetta/ui-kit-react@0.0.4/__palette__/distribution',
    'acme@0.0.2/__palette__/distribution',
    'acme@0.0.10/__palette__/distribution',
  ];

  it('a new palette starts on the platform\'s newest framework, UI kit and React', () => {
    const versions = frameworkVersionsOf(ids)!;
    expect(versions).toEqual({ framework: '0.0.9', react: '19.2.0', uiKit: '0.0.4' });
    const files = paletteTemplate('acme', versions);
    const pkg = JSON.parse(files['package.json']) as {
      name: string;
      exports: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      mosetta: Record<string, unknown>;
    };
    expect(pkg.name).toBe('acme');
    expect(pkg.exports).toEqual({ './*': './tiles/*/*.component.tsx' });
    expect(pkg.dependencies).toMatchObject({ '@mosetta/react': '0.0.9', '@mosetta/ui-kit-react': '0.0.4', react: '19.2.0', 'react-dom': '19.2.0' });
    expect(pkg.devDependencies['@types/react-dom'], 'a portal type-checks').toBe('^19');
    expect(pkg.devDependencies['@mosetta/build'], 'built by the build of its framework').toBe('0.0.9');
    expect(pkg.mosetta).toEqual({ title: 'acme' });
    expect(files['mosetta.json']).toBeUndefined();
    expect(frameworkVersionsOf(['@mosetta/ui-kit-react@0.0.4/text']), 'no framework — no template').toBeNull();

    // Confirm @mosetta/build discoverTilesIn discovers tiles/<name>/<name>.component.tsx from paletteTemplate
    const vfsFiles: Record<string, string> = {
      '/pal/package.json': files['package.json'],
      '/pal/tiles/card/card.component.tsx': 'export default function Card() { return null; }\n',
    };
    const vfs = {
      exists: (p: string) => Object.keys(vfsFiles).some((f) => f === p || f.startsWith(`${p}/`)),
      isDirectory: (p: string) => Object.keys(vfsFiles).some((f) => f.startsWith(`${p}/`)),
      readFile: (p: string) => vfsFiles[p],
      readJson: (p: string) => JSON.parse(vfsFiles[p]),
      readDir: (dir: string) => {
        const entries = new Map<string, boolean>();
        const prefix = dir.endsWith('/') ? dir : `${dir}/`;
        for (const f of Object.keys(vfsFiles)) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          const head = rest.split('/')[0];
          entries.set(head, rest.includes('/'));
        }
        return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }));
      },
      realPath: (p: string) => p,
    };
    const discovered = discoverTilesIn(vfs, { dir: '/pal', namespace: 'acme', version: '0.0.1' });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      name: 'card',
      facets: { component: '/pal/tiles/card/card.component.tsx' },
    });
  });

  it('a release is the patch after the newest released, or package.json\'s when that is newer', () => {
    expect(nextVersion('acme', ids, '0.0.1')).toBe('0.0.11');
    expect(nextVersion('acme', ids, '0.1.0')).toBe('0.1.0');
    expect(nextVersion('fresh', ids, '0.0.1')).toBe('0.0.1');
    expect(versionOf(withVersion('{"name":"acme","version":"0.0.1","private":true}', '0.0.2'))).toBe('0.0.2');
    expect(Object.keys(JSON.parse(withVersion('{"name":"acme","version":"0.0.1","private":true}', '0.0.2')))).toEqual(['name', 'version', 'private']);
    expect(versionOf('not json')).toBeNull();
  });

  it('orders and parses SemVer 2.0.0 prerelease and build metadata versions accurately', () => {
    const versions = frameworkVersionsOf([
      'deps/@mosetta/react@0.1.0-rc.1',
      'deps/@mosetta/react@0.1.0',
      'deps/react@19.2.0',
      '@mosetta/ui-kit-react@0.2.0-rc.1/__palette__/distribution',
      '@mosetta/ui-kit-react@0.2.0/__palette__/distribution',
    ]);
    expect(versions).toEqual({ framework: '0.1.0', react: '19.2.0', uiKit: '0.2.0' });
    expect(nextVersion('@acme/shop', ['@acme/shop@1.0.0-rc.1/__palette__/distribution'], '1.0.0')).toBe('1.0.0');
    expect(nextVersion('@acme/shop', ['@acme/shop@1.0.0/__palette__/distribution'], '1.0.0-rc.1')).toBe('1.0.1');
    expect(versionOf('{"version":"1.0.0-rc.1"}')).toBe('1.0.0-rc.1');
    expect(versionOf('{"version":"1.0.0-alpha.1+build.9"}')).toBe('1.0.0-alpha.1+build.9');
    expect(versionOf('{"version":"1.0.0-01"}')).toBeNull();
  });

  it('a build\'s files become the push `mosetta push` makes: both descriptors, every file with its hash', async () => {
    const files = new Map([
      ['public/index.json', encoder.encode(JSON.stringify({ version: 1, palettes: { acme: { latest: '0.0.1', versions: ['0.0.1'] } } }))],
      ['public/acme@0.0.1/manifest.json', encoder.encode(JSON.stringify({ version: 1, pkg: 'acme', release: '0.0.1', entities: [{ id: 'x' }] }))],
      ['public/acme@0.0.1/x/x.component.js', encoder.encode('x')],
      ['private/index.json', encoder.encode(JSON.stringify({ version: 1, palettes: {} }))],
    ]);
    const entries = parseTar(await pushBodyOf(files, { snapshot: 3 })) as { name: string; data: Uint8Array }[];
    const manifest = JSON.parse(decoder.decode(entries.find((e) => e.name === 'release.json')!.data)) as { catalogs: unknown; files: { public: { key: string; size: number; sha256: string }[] }; provenance: unknown };
    expect(manifest.catalogs).toEqual({ public: [{ id: 'x' }], private: [] });
    expect(manifest.files.public.map((f) => f.key)).toEqual(['acme@0.0.1/manifest.json', 'acme@0.0.1/x/x.component.js', 'index.json']);
    expect(manifest.files.public[1]).toEqual({ key: 'acme@0.0.1/x/x.component.js', size: 1, sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' });
    expect(manifest.provenance).toEqual({ snapshot: 3 });
    expect(entries.map((e) => e.name).sort()).toEqual(['private/index.json', 'public/acme@0.0.1/manifest.json', 'public/acme@0.0.1/x/x.component.js', 'public/index.json', 'release.json']);
  });
});

describe('the API: a palette\'s sources and its release from them', () => {
  const s3 = (store: string) => ({
    name: store, store, intent: 'read-write',
    connector: { transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: store === 'public-code' ? 'code' : 'private', prefix: 'projects/{subdomain}/', credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' } },
  });
  const template = parsePaletteTemplate(JSON.stringify({ palettes: { providers: [s3('public-code'), s3('private-code')] } }))!;

  async function api(forge: (body: Uint8Array) => ReturnType<typeof writeTar>) {
    const authority = await apiIdentityFixture();
    const { token } = await authority.issue(authority.bob);
    const { token: eves } = await authority.issue(authority.eve);
    const store = memoryStore();
    const pushed: { request: Request; grants: string[] | undefined }[] = [];
    const built: Uint8Array[] = [];
    const host: Omit<IApiHost, 'identity'> = {
      registry: authority.registry,
      cabinetProjectId: authority.cabinet.id,
      targets: new Map(),
      captureTarget: () => Promise.resolve(),
      fullIdOf: (module) => Promise.resolve(module === 'code' ? '@mosetta/api@0.0.7/code/server' : null),
      run: (request, grants) => {
        pushed.push({ request, grants: grants?.target.providers.map((g) => g.name) });
        return Promise.resolve(new Response(JSON.stringify({ ok: true, release: { id: 'r1' } })));
      },
      paletteTarget: (brand) => Promise.resolve(brand === 'acme' ? paletteTarget(template, 'acme') : null),
      ensurePalette: () => Promise.resolve(true),
      sourcesOf: () => Promise.resolve(Object.assign(store, { finish: () => Promise.resolve(), abandon: () => Promise.resolve() })),
      templateOf: () => Promise.resolve({ ...TEMPLATE }),
      build: async (_name, request) => {
        const body = new Uint8Array(await request.arrayBuffer());
        built.push(body);
        return new Response(forge(body));
      },
      releasedOf: () => Promise.resolve(['acme@0.0.3/__palette__/distribution']),
    };
    const call = (path: string, init: RequestInit = {}, who = token) => {
      const request = new Request(`https://api.mosetta.org${path}`, { ...init, headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
      return serveApi(request, { ...host, identity: authority.identity(request) });
    };
    return { call, store, pushed, built, eves };
  }

  const answer = (report: object, lock: string | null = null) => writeTar([
    { name: 'report.json', data: encoder.encode(JSON.stringify(report)) },
    ...(lock ? [{ name: 'pnpm-lock.yaml', data: encoder.encode(lock) }] : []),
    { name: 'out/public/index.json', data: encoder.encode(JSON.stringify({ version: 1, palettes: {} })) },
    { name: 'out/private/index.json', data: encoder.encode(JSON.stringify({ version: 1, palettes: {} })) },
  ]);

  it('reads the template before the first write, writes over the snapshot read, refuses a stale one and a stranger', async () => {
    const { call, eves } = await api(() => answer({ ok: true }));
    expect(await (await call('/v1/palettes/acme/sources', { method: 'GET' })).json()).toEqual({ snapshot: null, files: TEMPLATE });
    expect((await call('/v1/palettes/acme/sources', { method: 'GET' }, eves)).status, 'not a member').toBe(403);
    expect((await call('/v1/palettes/nobody/sources', { method: 'GET' })).status).toBe(404);
    const written = await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: null, write: { 'tiles/card/card.component.tsx': CARD } }) });
    expect(await written.json()).toMatchObject({ snapshot: 1, base: null, files: ['package.json', 'tiles/card/card.component.tsx', 'tsconfig.json'] });
    expect((await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: null, write: {} }) })).status, 'base moved').toBe(409);
    const read = await (await call('/v1/palettes/acme/sources', { method: 'GET' })).json() as { snapshot: number; files: Record<string, string> };
    expect(read.snapshot).toBe(1);
    expect(read.files['tiles/card/card.component.tsx']).toBe(CARD);
    await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: 1, remove: ['tiles/card/card.component.tsx'] }) });
    expect(await (await call('/v1/palettes/acme/sources?snapshot=1')).json()).toEqual(read);
    expect((await call('/v1/palettes/acme/sources?snapshot=1', {}, eves)).status).toBe(403);
    expect((await call('/v1/palettes/acme/sources?snapshot=3')).status).toBe(404);
    expect((await call('/v1/palettes/acme/sources?snapshot=0')).status).toBe(400);
  });

  it('a release builds the last snapshot as the next patch, keeps the version and the lock, and pushes into the palette alone', async () => {
    const { call, pushed, built, store } = await api(() => answer({ ok: true, ms: 1200, output: 'built' }, 'lockfileVersion: \'9.0\'\n'));
    await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: null, write: { 'tiles/card/card.component.tsx': CARD } }) });
    const res = await call('/v1/palettes/acme/release', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, version: '0.0.4', snapshot: 2, release: { id: 'r1' }, build: { ms: 1200, output: 'built' } });
    // the build was asked with the palette's files at the release's version, and what the target holds
    const asked = new Map((parseTar(built[0]) as { name: string; data: Uint8Array }[]).map((e) => [e.name, decoder.decode(e.data)]));
    expect(versionOf(asked.get('sources/package.json'))).toBe('0.0.4');
    expect(asked.get('sources/tiles/card/card.component.tsx')).toBe(CARD);
    expect(JSON.parse(asked.get('released.json')!)).toEqual(['acme@0.0.3/__palette__/distribution']);
    // the version and the lock are a snapshot of their own
    const head = (await readHead(store, 'acme'))!.snapshot;
    expect(head).toMatchObject({ n: 2, base: 1, note: 'release 0.0.4' });
    expect((await filesOf(store, head))['pnpm-lock.yaml']).toBe('lockfileVersion: \'9.0\'\n');
    // pushed as `mosetta push` pushes, the palette's target bound to that request alone
    expect(pushed).toHaveLength(1);
    expect(pushed[0].grants).toEqual(['palettes/acme:public-code', 'palettes/acme:private-code']);
    expect(new URL(pushed[0].request.url).pathname).toBe('/api/server-action/@mosetta/api@0.0.7/code/server/push');
    expect(JSON.parse(pushed[0].request.headers.get('x-mosetta-publish-target')!)).toMatchObject({ name: 'palettes/acme', palette: 'acme' });
    const manifest = JSON.parse(decoder.decode((parseTar(new Uint8Array(await pushed[0].request.arrayBuffer())) as { name: string; data: Uint8Array }[]).find((e) => e.name === 'release.json')!.data)) as { provenance: unknown };
    expect(manifest.provenance).toEqual({ snapshot: 2, built: 'platform', dirty: false });
  });

  it('a check builds the last snapshot as a release would, keeps nothing and spends no version', async () => {
    const { call, pushed, built, store } = await api(() => answer({ ok: true, ms: 900, output: 'built', times: { install: 400, typecheck: 300, build: 120 } }, 'lockfileVersion: \'9.0\'\n'));
    expect((await call('/v1/palettes/acme/check', { method: 'POST', body: '{}' })).status, 'nothing to check yet').toBe(404);
    await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: null, write: { 'tiles/card/card.component.tsx': CARD } }) });
    const res = await call('/v1/palettes/acme/check', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, snapshot: 1, output: 'built', times: { install: 400, typecheck: 300, build: 120 }, ms: 900 });
    const asked = new Map((parseTar(built[0]) as { name: string; data: Uint8Array }[]).map((e) => [e.name, decoder.decode(e.data)]));
    expect(JSON.parse(asked.get('options.json')!), 'asked as a check').toEqual({ mode: 'production', check: true });
    expect(versionOf(asked.get('sources/package.json')), 'the version as it is — none is spent').toBe('0.0.1');
    expect(pushed, 'nothing released').toEqual([]);
    expect((await readHead(store, 'acme'))!.snapshot.n, 'no snapshot written, the lock that moved included').toBe(1);
    expect((await call('/v1/palettes/acme/check', { method: 'POST', body: '{"snapshot": 7}' })).status, 'only the last').toBe(409);
  });

  it('a build that fails is the answer — where it stopped and why; nothing is kept or pushed', async () => {
    const { call, pushed, store } = await api(() => answer({ ok: false, stage: 'typecheck', output: 'tiles/card/card.component.tsx(1,1): error TS2322: nope' }));
    expect((await call('/v1/palettes/acme/release', { method: 'POST', body: '{}' })).status, 'nothing to release yet').toBe(404);
    await call('/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: null, write: { 'tiles/card/card.component.tsx': CARD } }) });
    const res = await call('/v1/palettes/acme/release', { method: 'POST', body: '{}' });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, refused: 'the build stopped at typecheck', stage: 'typecheck', output: 'tiles/card/card.component.tsx(1,1): error TS2322: nope', times: {} });
    expect(pushed).toEqual([]);
    expect((await readHead(store, 'acme'))!.snapshot.n, 'no snapshot of a release that did not happen').toBe(1);
  });
});
