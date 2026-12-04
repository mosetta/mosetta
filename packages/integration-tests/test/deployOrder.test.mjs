// deploy upload order: every artifact before the catalogs, the private aggregate last. A catalog
// published before its artifacts lets a page pin bytes that are not uploaded yet. And what goes up
// at all: the release plan — and the release itself, against a store that keeps write conditions.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { describe, expect, it } from 'vitest';
import {
  checkPaletteBuild,
  conflictMessage,
  describedBuild,
  frameworkFreeShape,
  manifestOf,
  planRelease,
  pushedBuild,
  readManifest,
  release,
  ReleaseRefused,
  releasePlan,
  settleRebuilds,
  sriOf,
  uploadPhases,
} from '../../build/src/release.mjs';
import { nextVersion } from '../../cli/src/version.mjs';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '../../stores/src/releaseContract.mjs';
import {
  DEPS_INDEX_KEY,
  EMPTY_STORE_INDEX,
  STORE_INDEX_KEY,
  readThreeTierCatalogFromMemFs,
} from './helpers/threeTierFixture.mjs';

const f = (key) => ({ file: `/dist/${key}`, key });

describe('deploy upload phases', () => {
  it('uploads artifacts and release manifests first, then prefabs and indexes, with private index last', () => {
    const phases = uploadPhases(
      [
        f(STORE_INDEX_KEY),
        f(DEPS_INDEX_KEY),
        f('acme-ui@1.0.0/manifest.json'),
        f('acme-ui@1.0.0/a/a.component.js'),
        f('acme-ui@1.0.0/a/a.component.json'),
      ],
      [f(STORE_INDEX_KEY), f('acme-ui@1.0.0/manifest.json'), f('acme-ui@1.0.0/s/s.server.mjs')],
    );
    expect(phases.map((p) => [p.store, p.files.map((x) => x.key)])).toEqual([
      ['public-code', ['acme-ui@1.0.0/manifest.json', 'acme-ui@1.0.0/a/a.component.js', 'acme-ui@1.0.0/a/a.component.json']],
      ['private-code', ['acme-ui@1.0.0/manifest.json', 'acme-ui@1.0.0/s/s.server.mjs']],
      ['public-code', [DEPS_INDEX_KEY, STORE_INDEX_KEY]],
      ['private-code', [STORE_INDEX_KEY]],
    ]);
  });

  it('uploads the distribution\'s prefabs with the public catalog, after every artifact they name', () => {
    const [artifacts, , catalog] = uploadPhases(
      [f(STORE_INDEX_KEY), f(DEPS_INDEX_KEY), f('acme-ui@1.0.0/a/a.component.js'), f('prefabs/workbench.unit.json')],
      [],
    );
    expect(artifacts.files.map((x) => x.key)).toEqual(['acme-ui@1.0.0/a/a.component.js']);
    expect(catalog.files.map((x) => x.key)).toEqual(['prefabs/workbench.unit.json', DEPS_INDEX_KEY, STORE_INDEX_KEY]);
  });

  it('keeps immutable public caching for artifacts and always revalidates the public catalog', () => {
    const [artifacts, , catalog] = uploadPhases([f(STORE_INDEX_KEY), f('x.js')], []);
    expect(artifacts.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(catalog.cacheControl).toBe('no-cache');
  });
});

// THE RELEASE PLAN: a deployed version never takes new bytes — and the catalog keeps every version
// deployed, so pages naming an older one keep rendering
describe('release plan', () => {
  const mod = (name, version, integrity) => ({
    id: `acme-ui@${version}/${name}/component`,
    reference: { namespace: 'acme-ui', name, type: 'component', version },
    integrity,
  });
  const pkg = (name, version, integrity, local = false) => ({
    id: `deps/${name}@${version}`,
    reference: { type: 'package', specifier: name, version },
    integrity,
    ...(local ? { local: true } : {}),
  });

  it('a store never deployed to takes everything', () => {
    const built = [mod('button', '1.0.0', 'sha-a'), pkg('react', '19.2.0', 'sha-r')];
    const plan = releasePlan([], built);
    expect([...plan.fresh]).toEqual(built.map((e) => e.id));
    expect(plan.catalog).toEqual(built);
    expect(plan.conflicts).toEqual([]);
  });

  it('the same bytes again: nothing to upload, nothing refused', () => {
    const deployed = [mod('button', '1.0.0', 'sha-a')];
    const plan = releasePlan(deployed, [mod('button', '1.0.0', 'sha-a')]);
    expect(plan.fresh.size).toBe(0);
    expect(plan.same).toEqual([deployed[0].id]);
  });

  it('a new version goes up BESIDE the deployed one — the catalog names both', () => {
    const plan = releasePlan([mod('button', '1.0.0', 'sha-a')], [mod('button', '1.0.1', 'sha-b')]);
    expect([...plan.fresh]).toEqual([mod('button', '1.0.1', 'sha-b').id]);
    expect(plan.catalog.map((e) => e.reference.version)).toEqual(['1.0.0', '1.0.1']);
  });

  it('new bytes under a deployed version are refused — the distribution, or a package of its own sources', () => {
    const plan = releasePlan(
      [mod('button', '1.0.0', 'sha-a'), pkg('@acme/kit-core', '1.0.0', 'sha-c', true)],
      [mod('button', '1.0.0', 'sha-NEW'), pkg('@acme/kit-core', '1.0.0', 'sha-NEW', true)],
    );
    expect(plan.conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0', 'package @acme/kit-core@1.0.0']);
    const message = conflictMessage(plan.conflicts, 'providers.json');
    expect(message).toContain('acme-ui@1.0.0: mosetta version patch --package acme-ui');
    expect(message).toContain('package @acme/kit-core@1.0.0: release a new version of the package');
  });

  it('a published package with other bytes under its version (another build tool): the first copy stays', () => {
    const plan = releasePlan([pkg('react', '19.2.0', 'sha-r')], [pkg('react', '19.2.0', 'sha-r2')]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.kept).toEqual([pkg('react', '19.2.0', 'sha-r').id]);
    expect(plan.catalog[0].integrity, 'the catalog names the bytes the store holds').toBe('sha-r');
  });

  it('what a release says about itself is part of it: other words under a deployed version are refused', () => {
    const distribution = (title) => ({ id: 'acme-ui@1.0.0/__palette__/distribution', reference: { namespace: 'acme-ui', name: 'acme-ui', type: 'distribution', version: '1.0.0' }, title, assets: [] });
    expect(releasePlan([distribution('Acme UI')], [{ ...distribution('Acme UI') }]).conflicts).toEqual([]);
    expect(releasePlan([distribution('Acme UI')], [distribution('Acme kit')]).conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0']);
  });
});

describe('a rebuild for a new framework is no new version', () => {
  const button = 'acme-ui@1.0.0/button/component';
  const code = (framework) => `(globalThis.__mosetta__=globalThis.__mosetta__||{})["${button}"]=[function(){ /* the button */ },["deps/@mosetta/react@${framework}","deps/react@19.2.0"]];`;

  it('the framework\'s versions are left out of the shape; anything else stays', () => {
    expect(frameworkFreeShape(code('0.0.1'))).toBe(frameworkFreeShape(code('0.0.2')));
    expect(frameworkFreeShape(code('0.0.1').replace('19.2.0', '19.3.0')), 'another react is another block').not.toBe(frameworkFreeShape(code('0.0.1')));
  });

  it('a conflict that differs only in the framework stays as deployed; a real change is still refused', async () => {
    const plan = releasePlan(
      [{ id: button, reference: { namespace: 'acme-ui', type: 'component', version: '1.0.0' }, integrity: 'sha-old' }],
      [{ id: button, reference: { namespace: 'acme-ui', type: 'component', version: '1.0.0' }, integrity: 'sha-new' }],
    );
    const rebuilt = await settleRebuilds(plan, async () => code('0.0.1'), async () => code('0.0.2'));
    expect(rebuilt.conflicts).toEqual([]);
    expect(rebuilt.rebuilt).toEqual([button]);
    expect(rebuilt.catalog[0].integrity, 'the catalog names the deployed bytes').toBe('sha-old');
    const changed = await settleRebuilds(plan, async () => code('0.0.1'), async () => code('0.0.2').replace('the button', 'a new button'));
    expect(changed.conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0']);
  });
});

// THE RELEASE against a store that keeps write conditions the way R2 does: `If-None-Match: *`
// writes only where nothing is, `If-Match` only over exactly that copy — 412 otherwise
describe('release', () => {
  const text = (value) => new TextEncoder().encode(value);

  function memoryStore({ attested = true } = {}) {
    const objects = new Map();
    const writes = [];
    let generation = 0;
    const store = {
      objects,
      writes,
      /** called before every write — a test makes another release land in between */
      beforePut: null,
      async get(key) {
        const object = objects.get(key);
        const response = object ? new Response(object.body, { headers: { etag: object.etag } }) : new Response('missing', { status: 404 });
        return key === RELEASE_STORE_CONTRACT_KEY && attested ? declareAtomicReleaseStore(response) : response;
      },
      async put(key, body, meta = {}) {
        if (store.beforePut) await store.beforePut(key);
        const there = objects.get(key);
        if (meta.ifNoneMatch === '*' && there) return new Response('present', { status: 412 });
        if (meta.ifMatch && there?.etag !== meta.ifMatch) return new Response('changed', { status: 412 });
        const etag = `"${++generation}"`;
        objects.set(key, { body: typeof body === 'string' ? text(body) : body, etag, meta });
        writes.push(key);
        return new Response(null, { headers: { etag } });
      },
    };
    return store;
  }

  const tileDescriptorsOf = (store) => {
    const map = new Map([...store.objects].map(([k, v]) => [`s/${k}`, v.body]));
    return readThreeTierCatalogFromMemFs(map, 's');
  };
  const entity = (name, version, integrity, type = 'component') => ({
    id: `acme-ui@${version}/${name}/${type}`,
    reference: { namespace: 'acme-ui', name, type, version },
    integrity,
  });

  /** a built distribution: a component (js + css), a server module, pages.json and a prefab */
  function distribution({ version = '1.0.0', code = 'the button' } = {}) {
    const button = entity('button', version, `sha-${code}`);
    const server = entity('data', version, `sha-server-${code}`, 'server');
    const files = {
      public: {
        [STORE_INDEX_KEY]: JSON.stringify(EMPTY_STORE_INDEX),
        [DEPS_INDEX_KEY]: JSON.stringify({ version: 1, entries: {} }),
        [`acme-ui@${version}/button/button.component.js`]: code,
        [`acme-ui@${version}/button/button.styles.css`]: '.button{}',
        'pages.json': '[]',
        'prefabs/acme-ui/header.json': '{}',
      },
      private: {
        [STORE_INDEX_KEY]: JSON.stringify(EMPTY_STORE_INDEX),
        [`acme-ui@${version}/data/data.server.mjs`]: `server of ${code}`,
      },
    };
    return {
      catalogs: { public: [button], private: [server] },
      files: { public: Object.keys(files.public), private: Object.keys(files.private) },
      async read(side, key) {
        return key in files[side] ? text(files[side][key]) : null;
      },
      ids: { button: button.id, server: server.id },
    };
  }

  it('a store never released into takes everything: artifacts first, the private catalog last', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    const build = distribution();
    const result = await release(stores, build);
    expect(result.fresh).toEqual(['acme-ui@1.0.0']);
    expect(result.catalogs.public.before, 'there was no catalog').toBeNull();
    expect(tileDescriptorsOf(stores.public).map((e) => e.id)).toEqual([build.ids.button]);
    expect(tileDescriptorsOf(stores.private).map((e) => e.id)).toEqual([build.ids.server]);
    const order = [...stores.public.writes.map((k) => `public:${k}`)];
    expect(order.indexOf(`public:${STORE_INDEX_KEY}`), 'the public root index after every public artifact').toBe(order.length - 1);
    expect(order.indexOf(`public:${DEPS_INDEX_KEY}`), 'deps/index.json right before root index.json').toBe(order.length - 2);
    expect(order.indexOf('public:prefabs/acme-ui/header.json')).toBe(order.length - 3);
    expect(stores.public.objects.get('pages.json').meta.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(stores.public.objects.get(STORE_INDEX_KEY).meta.cacheControl).toBe('no-cache');
  });

  it.each(['public', 'private'])('checks both store contracts before any PUT when the %s store is unverified', async (unverified) => {
    const stores = { public: memoryStore({ attested: unverified !== 'public' }), private: memoryStore({ attested: unverified !== 'private' }) };
    await expect(release(stores, distribution())).rejects.toThrow(`${unverified} code store does not declare an atomic write contract`);
    expect(stores.public.writes).toEqual([]);
    expect(stores.private.writes).toEqual([]);
  });

  it('a distribution of server modules only is new in the private catalog alone — and said so', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    const server = entity('data', '1.0.0', 'sha-server', 'server');
    const files = { [STORE_INDEX_KEY]: JSON.stringify(EMPTY_STORE_INDEX), 'acme-ui@1.0.0/data/data.server.mjs': 'server' };
    const result = await release(stores, {
      catalogs: { public: [], private: [server] },
      files: { public: [STORE_INDEX_KEY], private: Object.keys(files) },
      read: async (side, key) => (side === 'private' && key in files ? text(files[key]) : side === 'public' && key === STORE_INDEX_KEY ? text(JSON.stringify(EMPTY_STORE_INDEX)) : null),
    });
    expect(result.fresh).toEqual(['acme-ui@1.0.0']);
    expect(tileDescriptorsOf(stores.private).map((e) => e.id)).toEqual([server.id]);
  });

  it('the same build again writes no module file, and the catalogs over the copies it read', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    await release(stores, distribution());
    const before = stores.public.objects.get(STORE_INDEX_KEY).etag;
    stores.public.writes.length = 0;
    const again = await release(stores, distribution());
    expect(again.fresh).toEqual([]);
    expect(stores.public.writes.filter((k) => k.startsWith('acme-ui@')), 'no module file again').toEqual([]);
    expect(stores.public.objects.get(STORE_INDEX_KEY).meta.ifMatch, 'written over exactly the copy read').toBe(before);
  });

  it('resumes the private catalog from the binding after the public catalog was already written', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    const build = distribution();
    stores.private.beforePut = async (key) => {
      if (key === STORE_INDEX_KEY) throw new Error('Private index write interrupted');
    };
    await expect(release(stores, build)).rejects.toThrow('Private index write interrupted');
    expect(tileDescriptorsOf(stores.public).map((e) => e.id)).toEqual([build.ids.button]);
    expect(stores.private.objects.has(STORE_INDEX_KEY)).toBe(false);
    stores.private.beforePut = null;
    stores.public.writes.length = 0;
    stores.private.writes.length = 0;

    await release(stores, build);
    expect(tileDescriptorsOf(stores.private).map((e) => e.id)).toEqual([build.ids.server]);
    for (const store of Object.values(stores)) {
      expect(store.writes.filter((key) => key.startsWith('acme-ui@') || key.startsWith('releases/bindings/'))).toEqual([]);
    }
  });

  it('two releases at once: the one overtaken plans again, and the catalog names both', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    await release(stores, distribution());
    // while 1.0.1 is about to write the public catalog, 1.0.2 lands
    let interfered = false;
    stores.public.beforePut = async (key) => {
      if (key !== STORE_INDEX_KEY || interfered) return;
      interfered = true;
      stores.public.beforePut = null;
      await release(stores, distribution({ version: '1.0.2', code: 'the third button' }));
    };
    const result = await release(stores, distribution({ version: '1.0.1', code: 'another button' }));
    expect(result.attempts, 'planned again after being overtaken').toBe(2);
    expect(tileDescriptorsOf(stores.public).map((e) => e.reference.version).sort()).toEqual(['1.0.0', '1.0.1', '1.0.2']);
    expect(tileDescriptorsOf(stores.private).map((e) => e.reference.version).sort()).toEqual(['1.0.0', '1.0.1', '1.0.2']);
  });

  it('new bytes under a released version are refused before anything is written', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    await release(stores, distribution());
    stores.public.writes.length = 0;
    const refused = release(stores, distribution({ code: 'a changed button' }), { label: 'providers.json' });
    await expect(refused).rejects.toBeInstanceOf(ReleaseRefused);
    await expect(refused).rejects.toThrow(/acme-ui@1\.0\.0: mosetta version patch --package acme-ui/);
    expect(stores.public.writes).toEqual([]);
  });

  it('a module file left with other bytes (a release in flight or failed) is refused; the same bytes finish the job', async () => {
    const leftover = { public: memoryStore(), private: memoryStore() };
    const build = distribution();
    const key = 'acme-ui@1.0.0/button/button.component.js';
    await leftover.public.put(key, 'someone else\'s button');
    await expect(release(leftover, build)).rejects.toThrow(/already in the store with other bytes/);
    expect(leftover.public.objects.has(STORE_INDEX_KEY), 'no catalog names it').toBe(false);

    const rerun = { public: memoryStore(), private: memoryStore() };
    await rerun.public.put(key, 'the button');
    await release(rerun, build);
    expect(tileDescriptorsOf(rerun.public).map((e) => e.id)).toEqual([build.ids.button]);
  });

  it('a weakened ETag (R2 compressing its answer) still conditions the write — by its bare value', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    await release(stores, distribution());
    for (const store of Object.values(stores)) {
      const get = store.get;
      store.get = async (key) => {
        const res = await get(key);
        const etag = res.headers.get('etag');
        const headers = new Headers(res.headers);
        if (etag) headers.set('etag', `W/${etag}`);
        return new Response(res.body, { status: res.status, headers });
      };
    }
    const result = await release(stores, distribution({ version: '1.0.1', code: 'another button' }));
    expect(result.attempts, 'not mistaken for another release').toBe(1);
    expect(tileDescriptorsOf(stores.public).map((e) => e.reference.version)).toEqual(['1.0.0', '1.0.1']);
  });

  it('a dry run plans and writes nothing; a store without ETags is refused', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    const planned = await release(stores, distribution(), { dryRun: true });
    expect(planned).toMatchObject({ dryRun: true, fresh: ['acme-ui@1.0.0'], conflicts: [] });
    expect(stores.public.writes).toEqual([]);

    const blind = memoryStore();
    blind.objects.set(STORE_INDEX_KEY, { body: text(JSON.stringify(EMPTY_STORE_INDEX)), etag: '"1"' });
    const get = blind.get;
    blind.get = async (key) => {
      const res = await get(key);
      return new Response(res.body, { status: res.status });
    };
    await expect(release({ public: blind, private: memoryStore() }, distribution())).rejects.toThrow(/gives no ETag/);
  });
});

// THE PUSH: a release sent to a platform — a manifest of the build, the plan the platform answers
// with, the files it asked for — every byte checked against the manifest, and a fresh module's code
// against the catalog entry that vouches for it
describe('push', () => {
  const text = (value) => new TextEncoder().encode(value);
  function memoryStore() {
    const objects = new Map();
    let n = 0;
    return {
      objects,
      async get(key) {
        const o = objects.get(key);
        const response = o ? new Response(o.body, { headers: { etag: o.etag } }) : new Response('missing', { status: 404 });
        return key === RELEASE_STORE_CONTRACT_KEY ? declareAtomicReleaseStore(response) : response;
      },
      async put(key, body, meta = {}) {
        const there = objects.get(key);
        if (meta.ifNoneMatch === '*' && there) return new Response('present', { status: 412 });
        if (meta.ifMatch && there?.etag !== meta.ifMatch) return new Response('changed', { status: 412 });
        const etag = `"${++n}"`;
        objects.set(key, { body: typeof body === 'string' ? text(body) : body, etag });
        return new Response(null, { headers: { etag } });
      },
    };
  }

  async function build(code = 'the button', { vouch = code } = {}) {
    const id = 'acme-ui@1.0.0/button/component';
    const files = {
      public: {
        [STORE_INDEX_KEY]: JSON.stringify(EMPTY_STORE_INDEX),
        'acme-ui@1.0.0/button/button.component.js': code,
        'acme-ui@1.0.0/button/button.styles.css': '.b{}',
      },
      private: { [STORE_INDEX_KEY]: JSON.stringify(EMPTY_STORE_INDEX) },
    };
    const button = { id, reference: { namespace: 'acme-ui', name: 'button', type: 'component', version: '1.0.0' }, integrity: await sriOf(text(vouch)) };
    return {
      id,
      catalogs: { public: [button], private: [] },
      files: { public: Object.keys(files.public), private: Object.keys(files.private) },
      async read(side, key) {
        return key in files[side] ? text(files[side][key]) : null;
      },
    };
  }

  it('a tile whose code is not what its tile descriptor vouches for is refused', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    await expect(release(stores, await build('the button', { vouch: 'another button' }))).rejects.toThrow(/not the bytes its tile descriptor vouches for/);
    expect(stores.public.objects.has(STORE_INDEX_KEY)).toBe(false);
    await release(stores, await build());
    expect(stores.public.objects.has(STORE_INDEX_KEY)).toBe(true);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('manifest → plan → the files asked for → the same release as written directly', async () => {
    const stores = { public: memoryStore(), private: memoryStore() };
    const built = await build();
    const manifest = readManifest(JSON.parse(JSON.stringify(await manifestOf(built, { commit: 'abc', dirty: false }))));
    expect(manifest.provenance).toEqual({ commit: 'abc', dirty: false });
    const plan = await planRelease(stores, describedBuild(manifest));
    expect(plan.fresh).toEqual(['acme-ui@1.0.0']);
    expect(plan.need.public.sort()).toEqual(['acme-ui@1.0.0/button/button.component.js', 'acme-ui@1.0.0/button/button.styles.css']);
    const provided = new Map(await Promise.all(plan.need.public.map(async (key) => [`public/${key}`, await built.read('public', key)])));
    const result = await release(stores, await pushedBuild(manifest, provided));
    expect(result.fresh).toEqual(['acme-ui@1.0.0']);
    // a conflict's code is asked for, to settle it on the platform's side
    const again = await planRelease(stores, describedBuild(readManifest(await manifestOf(await build('a changed button'), {}))));
    expect(again.conflicts.map((c) => c.release)).toEqual(['acme-ui@1.0.0']);
    expect(again.need.public).toContain('acme-ui@1.0.0/button/button.component.js');
  }, 2 * COLD_BUILD_TIMEOUT);

  it('a push brings only the manifest\'s files, each the one it names', async () => {
    const built = await build();
    const manifest = await manifestOf(built);
    const key = 'acme-ui@1.0.0/button/button.component.js';
    await expect(pushedBuild(manifest, new Map([[`public/${key}`, text('tampered')]]))).rejects.toThrow(/is not the file the manifest names/);
    await expect(pushedBuild(manifest, new Map([['public/extra.js', text('x')]]))).rejects.toThrow(/is not in the manifest/);
    expect(() => readManifest({ catalogs: {}, files: {} })).toThrow(ReleaseRefused);
  }, COLD_BUILD_TIMEOUT);
});

describe('a tile palette of the platform', () => {
  const own = (type, name, extra = {}) => ({
    id: type === 'distribution' ? 'acme@1.0.0/__palette__/distribution' : `acme@1.0.0/${name}/${type}`,
    reference: { namespace: 'acme', type, name, version: '1.0.0' },
    ...extra,
  });
  const sri = { integrity: 'sha256-x' };

  it('holds tiles of its brand and packages, each with its integrity; its descriptor needs none', () => {
    expect(() => checkPaletteBuild({
      public: [own('component', 'card', sri), own('distribution', 'acme'), { id: 'deps/dayjs@1.0.0', ...sri }],
      private: [own('server', 'cards', sri)],
    }, 'acme')).not.toThrow();
  });

  it('refuses another brand\'s tiles, a tile without integrity, a fragment — saying each', () => {
    let refused;
    try {
      checkPaletteBuild({
        public: [own('component', 'card'), { id: '@mosetta/ui-kit-react@0.0.9/text/component', ...sri }, own('prefab', 'hero')],
        private: [],
      }, 'acme');
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(ReleaseRefused);
    expect(refused.message).toMatch(/not a tile palette of acme/);
    expect(refused.message).toMatch(/acme@1\.0\.0\/card\/component names no integrity/);
    expect(refused.message).toMatch(/@mosetta\/ui-kit-react@0\.0\.9\/text\/component is not of the brand acme/);
    expect(refused.message).toMatch(/acme@1\.0\.0\/hero\/prefab is a fragment/);
  });
});

describe('mosetta version', () => {
  it('raises X.Y.Z at its level', () => {
    expect(nextVersion('0.0.1', 'patch')).toBe('0.0.2');
    expect(nextVersion('0.4.7', 'minor')).toBe('0.5.0');
    expect(nextVersion('1.4.7', 'major')).toBe('2.0.0');
    expect(() => nextVersion('1.0.0-rc.1', 'patch')).toThrow(/not X\.Y\.Z/);
    expect(() => nextVersion('1.0.0', 'huge')).toThrow(/patch, minor, major/);
  });
});
