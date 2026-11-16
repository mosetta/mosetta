// @mosetta/content unit test: zod schema factories + the revision state machine over an
// in-memory transport. Pure node — no provider, no workerd; the e2e counterpart is editorContentE2E.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_ENTRY = path.resolve(here, '..', '..', 'content', 'src', 'content.ts');

describe('@mosetta/content model', () => {
  const APP = '_ns_demo_t_component_n_main_v_0_0_1';
  const CMP = '_ns_demo_t_component_n_hello_v_0_0_1';
  const page = {
    id: 'home',
    reference: APP,
    pattern: '/',
    fallback: CMP,
    children: [{ id: 'n1', reference: CMP, children: [], slot: 'main', settings: { color: 'red' } }],
  };

  // in-memory transport for the repository phase; mimics the real store's contract, including
  // the drafts prefix listing (ids, not file names) and the 412 seq-chain refusal on draft writes
  class MemTransport {
    constructor(makeConflict) { this.files = new Map(); this.makeConflict = makeConflict; }
    async read(p) { return this.files.has(p) ? JSON.parse(JSON.stringify(this.files.get(p))) : null; }
    async write(p, json) {
      if (/\/drafts\/[^/]+\.json$/.test(p)) {
        const stored = this.files.get(p);
        const expected = Number.isInteger(stored?.seq) ? stored.seq + 1 : 1;
        if (json?.seq !== expected && stored !== undefined) throw this.makeConflict(`draft seq ${json?.seq} does not follow stored seq ${stored?.seq}`);
        if (stored === undefined && json?.seq !== 1) throw this.makeConflict('first write of a draft must carry seq 1');
      }
      this.files.set(p, JSON.parse(JSON.stringify(json)));
    }
    async list(prefix) {
      if (prefix.endsWith('/drafts/')) {
        return [...this.files.keys()]
          .filter((k) => k.startsWith(prefix) && k.endsWith('.json'))
          .map((k) => k.slice(prefix.length, -'.json'.length))
          .sort();
      }
      const names = new Set();
      for (const k of this.files.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split('/')[0]);
      return [...names].sort();
    }
    async delete(p) {
      this.files.delete(p);
      for (const k of [...this.files.keys()]) if (k.startsWith(`${p}/`)) this.files.delete(k);
    }
    async keys(prefix) { return [...this.files.keys()].filter((k) => k.startsWith(prefix)).sort(); }
    markers() { return [...this.files.keys()].filter((k) => k.startsWith('pages/published/')).sort(); }
  }

  let tmp = '';
  let createContentSchemas = null;
  let ContentRepository = null;
  let ContentError = null;
  let ContentTransportError = null;
  let maxRevision = null;
  let z = null;

  const rejects = async (fn, code) => {
    try { await fn(); } catch (e) {
      assert.ok(e instanceof ContentError, `expected ContentError, got ${e}`);
      assert.equal(e.code, code);
      return;
    }
    assert.fail(`expected ContentError(${code})`);
  };

  beforeAll(async () => {
    // bundle the TS package once (same config as buildServerModule) and import it as a real ES module
    const bundle = await esbuild.build({
      entryPoints: [CONTENT_ENTRY],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-contentmodel-'));
    const modFile = path.join(tmp, 'content.mjs');
    fs.writeFileSync(modFile, bundle.outputFiles[0].text);
    const content = await import(pathToFileURL(modFile).href);
    ({ createContentSchemas, ContentRepository, ContentError, ContentTransportError, maxRevision } = content);

    // zod comes from the server-action package (the same version the isolate glue injects)
    const req = createRequire(path.resolve(here, '..', '..', 'server-action', 'package.json'));
    const zodModule = await import(pathToFileURL(req.resolve('zod')).href);
    z = zodModule.z ?? zodModule.default?.z ?? zodModule.default;
  }, 120_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('validates schemas: canonical refs, tree recursion, page/prefab docs, meta', () => {
    const s = createContentSchemas(z);
    expect(s.pageDoc.safeParse(page).success, 'valid page doc passes').toBe(true);
    expect(s.pageDoc.safeParse({ ...page, reference: 'not-canonical' }).success, 'non-canonical reference rejected').toBe(false);
    expect(s.pageDoc.safeParse({ ...page, pattern: 'no-slash' }).success, 'pattern must start with /').toBe(false);
    expect(
      s.pageDoc.safeParse({ ...page, children: [{ id: 'x', reference: 'broken', children: [] }] }).success,
      'nested node references are validated',
    ).toBe(false);
    expect(
      s.pageDoc.safeParse({ ...page, seq: 3, createdAt: '2026-08-10T00:00:00Z', baseRev: 1, title: 'wip' }).success,
      'a draft page carries its working fields',
    ).toBe(true);
    expect(s.prefabDoc.safeParse({ root: { id: 'r', reference: CMP, children: [] } }).success, 'valid prefab doc passes').toBe(true);
    expect(s.prefabDoc.safeParse({ attributes: {} }).success, 'prefab requires root').toBe(false);
    expect(s.entityName.safeParse('BadName').success, 'entity names are lowerCamel').toBe(false);
    expect(s.revision.safeParse(0).success, 'revisions are positive ints').toBe(false);
    expect(s.draftId.safeParse('4a1b2c3d-0e5f-4a6b-8c7d-9e0f1a2b3c4d').success, 'uuid draft ids pass').toBe(true);
    expect(s.draftId.safeParse('With.Dots').success, 'draft ids are dot-free lowercase').toBe(false);
    expect(s.meta.safeParse({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }).success, 'meta = publish history').toBe(true);
    expect(s.meta.safeParse({ scopeId: 'common', accessVersion: 1, live: null, versions: { 1: 'draft' } }).success, 'drafts no longer live in the meta').toBe(false);
  });

  it('guards the draft chain itself over a store that enforces nothing (R2): no resurrection, no silent overwrite', async () => {
    // a plain object store: writes whatever it is given, like R2 behind the S3 transport
    const plain = new MemTransport(() => new Error('never'));
    plain.write = async (p, json) => { plain.files.set(p, JSON.parse(JSON.stringify(json))); };
    const repo = new ContentRepository(plain);
    const id = await repo.create('pages', 'home', page, 'common');
    await repo.saveDraft('pages', 'home', id, { ...page, seq: 2 });
    await rejects(() => repo.saveDraft('pages', 'home', id, { ...page, seq: 2 }), 'CONFLICT');

    // a canvas still holding a DISCARDED draft autosaves — refused, the draft stays gone
    await repo.discardDraft('pages', 'home', id);
    await rejects(() => repo.saveDraft('pages', 'home', id, { ...page, seq: 3 }), 'CONFLICT');
    expect(await repo.listDrafts('pages', 'home'), 'the discarded draft did not come back').toEqual([]);

    // …and one holding a PUBLISHED draft (it became a revision) likewise
    const second = await repo.createDraft('pages', 'home').catch(() => null)
      ?? { id: await repo.forkDraft('pages', 'home', { ...page }).then((d) => d.id) };
    await repo.publish('pages', 'home', second.id);
    await rejects(() => repo.saveDraft('pages', 'home', second.id, { ...page, seq: 2 }), 'CONFLICT');
    expect(await repo.listDrafts('pages', 'home'), 'the published draft did not come back').toEqual([]);
  });

  it('a FROZEN page is read, never changed: no draft, no publish, no delete — and nobody takes its route', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const workbench = { ...page, id: 'workbench', pattern: '/workbench' };
    await repo.publish('pages', 'workbench', await repo.create('pages', 'workbench', workbench, 'common'));
    const meta = await transport.read('pages/workbench/page.json');
    await transport.write('pages/workbench/page.json', { ...meta, locked: true });

    expect((await repo.load('pages', 'workbench')).doc.pattern, 'reading stays open').toBe('/workbench');
    await rejects(() => repo.createDraft('pages', 'workbench'), 'LOCKED');
    await rejects(() => repo.forkDraft('pages', 'workbench', workbench), 'LOCKED');
    await rejects(() => repo.delete('pages', 'workbench'), 'LOCKED');
    expect(transport.markers()).toEqual(['pages/published/%2Fworkbench~workbench~1']);

    // another page may be drafted at the route, but not published there
    const squatter = await repo.create('pages', 'squatter', { ...page, id: 'squatter', pattern: '/workbench' }, 'common');
    await rejects(() => repo.publish('pages', 'squatter', squatter), 'LOCKED');
    expect(transport.markers(), 'the frozen page still owns its route').toEqual(['pages/published/%2Fworkbench~workbench~1']);
  });

  it('a draft is named by two words at birth; a publication keeps the name it was given', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const first = await repo.create('pages', 'named', { ...page, id: 'named', pattern: '/named' }, 'common');
    expect((await repo.loadDraft('pages', 'named', first)).doc.title, 'words, not an id').toMatch(/^[a-z]+-[a-z]+$/);
    const rev = await repo.publish('pages', 'named', first, '  Autumn launch ');
    expect((await transport.read('pages/named/page.json')).names, 'trimmed, by revision').toEqual({ [String(rev)]: 'Autumn launch' });
    // a copy of a named draft gets words of its own; publishing without a name adds none
    const copy = await repo.forkDraft('pages', 'named', { ...page, id: 'named', pattern: '/named', title: 'kept-words' });
    expect((await repo.loadDraft('pages', 'named', copy.id)).doc.title).not.toBe('kept-words');
    const next = await repo.publish('pages', 'named', copy.id);
    expect((await transport.read('pages/named/page.json')).names, 'the earlier name stays, the new revision has none').toEqual({ [String(rev)]: 'Autumn launch' });
    expect(next).toBe(rev + 1);
  });

  it('a FROZEN page answering for a subtree owns every address under it — the shell\'s own', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const shell = { ...page, id: 'workbench', pattern: '/workbench/{...rest}' };
    await repo.publish('pages', 'workbench', await repo.create('pages', 'workbench', shell, 'common'));
    const meta = await transport.read('pages/workbench/page.json');
    await transport.write('pages/workbench/page.json', { ...meta, locked: true });
    // a literal under the base would stand in front of the shell (a literal beats a rest)
    for (const [i, taken] of ['/workbench/pages', '/workbench/pages/home', '/workbench/{x}'].entries()) {
      const name = `squatter${i}`;
      const draft = await repo.create('pages', name, { ...page, id: name, pattern: taken }, 'common');
      await rejects(() => repo.publish('pages', name, draft), 'LOCKED');
    }
    // beside it is fine
    const beside = await repo.create('pages', 'beside', { ...page, id: 'beside', pattern: '/workbenchx' }, 'common');
    await repo.publish('pages', 'beside', beside);
    expect(transport.markers().some((k) => k.includes('~beside~')), 'a neighbour publishes freely').toBe(true);
  });

  it('a page deleted while LIVE leaves its route gone; publishing there again brings it back', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const gone = () => [...transport.files.keys()].filter((k) => k.startsWith('pages/gone/')).sort();
    const post = { ...page, id: 'post', pattern: '/blog/post' };
    await repo.publish('pages', 'post', await repo.create('pages', 'post', post, 'common'));
    await repo.delete('pages', 'post');
    expect(gone()).toEqual(['pages/gone/%2Fblog%2Fpost']);

    // a draft that never went live leaves nothing behind
    await repo.create('pages', 'never', { ...page, id: 'never', pattern: '/never' }, 'common');
    await repo.delete('pages', 'never');
    expect(gone()).toEqual(['pages/gone/%2Fblog%2Fpost']);

    // a new page at the route lives again
    await repo.publish('pages', 'post2', await repo.create('pages', 'post2', { ...post, id: 'post2' }, 'common'));
    expect(gone()).toEqual([]);

    // two live pages at one route: deleting one leaves the route alive
    await repo.publish('pages', 'twin', await repo.create('pages', 'twin', { ...post, id: 'twin' }, 'common'));
    await repo.delete('pages', 'twin');
    expect(gone(), 'post2 still answers there').toEqual([]);
  });

  it('every change of the live site rewrites the generation marker; a store that keeps none still publishes', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const marker = () => JSON.stringify(transport.files.get('generation.json') ?? null);
    const id = await repo.create('pages', 'home', page, 'common');
    expect(marker(), 'a draft changes nothing live').toBe('null');
    await repo.publish('pages', 'home', id);
    const published = marker();
    expect(published, 'a publish writes the marker').not.toBe('null');
    expect(await repo.refreshLiveSite(), 'the refresh writes it too').toBe(true);
    const refreshed = marker();
    expect(refreshed).not.toBe(published);
    await repo.delete('pages', 'home');
    expect(marker(), 'a deletion rewrites it').not.toBe(refreshed);

    // the dev store refuses the marker: nothing is kept there, and nothing breaks
    const devLike = new MemTransport((msg) => new ContentTransportError(412, msg));
    const write = devLike.write.bind(devLike);
    devLike.write = async (p, json) => {
      if (p === 'generation.json') throw new ContentTransportError(400, 'not a content path');
      return write(p, json);
    };
    const dev = new ContentRepository(devLike);
    const draft = await dev.create('pages', 'home', page, 'common');
    expect(await dev.publish('pages', 'home', draft), 'the publish went through').toBe(1);
    expect(await dev.refreshLiveSite(), 'nothing to refresh').toBe(false);
  });

  it('a page too large to render is not published; the draft stays', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    const huge = { ...page, children: Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, reference: CMP, children: [], settings: { text: 'x'.repeat(150_000) } })) };
    const id = await repo.create('pages', 'home', huge, 'common');
    await rejects(() => repo.publish('pages', 'home', id), 'TOO_LARGE');
    expect(transport.files.has('pages/home/versions/1.json'), 'nothing written').toBe(false);
    expect(transport.files.has(`pages/home/drafts/${id}.json`), 'the draft is kept to be trimmed').toBe(true);
  });

  it('a store without roots.json gets the WHOLE live site in it at the next publish, not one entity', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);
    for (const name of ['home', 'about']) {
      const draft = await repo.create('pages', name, { ...page, id: name, pattern: name === 'home' ? '/' : '/about' }, 'common');
      await repo.publish('pages', name, draft);
    }
    // a store from before the file: it is gone
    transport.files.delete('roots.json');
    const prefab = { id: 'frame', root: { id: 'r', reference: 'frame', children: [{ id: 'c', reference: CMP, children: [] }] } };
    const draft = await repo.create('prefabs', 'frame', prefab, 'common', 'unit');
    await repo.publish('prefabs', 'frame', draft);
    const roots = transport.files.get('roots.json');
    expect(Object.keys(roots.pages).sort(), 'every live page is named').toEqual(['about', 'home']);
    expect(Object.keys(roots.prefabs)).toEqual(['frame']);
  });

  it('runs the repository machine: create/list/loadDraft/saveDraft/publish/discard/delete on two axes', async () => {
    const transport = new MemTransport((msg) => new ContentTransportError(412, msg));
    const repo = new ContentRepository(transport);

    // create → an empty publish history + the doc as the FIRST DRAFT (random id, seq 1)
    const firstId = await repo.create('pages', 'home', page, 'common');
    expect(typeof firstId).toBe('string');
    await rejects(() => repo.create('pages', 'home', page, 'common'), 'ALREADY_EXISTS');
    const listed = await repo.list('pages');
    expect(listed.map((e) => e.name)).toEqual(['home']);
    expect(listed[0].meta, 'meta knows no drafts').toEqual({ scopeId: 'common', accessVersion: 1, live: null, versions: {} });
    expect(listed[0].drafts.map((d) => d.id), 'the draft shows in the prefix listing').toEqual([firstId]);
    expect(listed[0].drafts[0].seq, 'a fresh draft starts its write chain at 1').toBe(1);
    await rejects(() => repo.load('pages', 'home'), 'NO_REVISION'); // nothing published yet

    const opened = await repo.loadDraft('pages', 'home', firstId);
    expect(opened.doc, 'the draft carries the doc + stamped working fields, named by two words').toEqual({ ...page, seq: 1, createdAt: opened.doc.createdAt, title: expect.stringMatching(/^[a-z]+-[a-z]+$/) });

    // the save is a CHAIN: seq must follow what is stored; a stale writer gets CONFLICT
    await repo.saveDraft('pages', 'home', firstId, { ...page, pattern: '/v2', seq: 2 });
    await rejects(() => repo.saveDraft('pages', 'home', firstId, { ...page, seq: 2 }), 'CONFLICT');

    // publish → version 1 appears (working fields stripped), live flips, the draft is gone
    expect(await repo.publish('pages', 'home', firstId)).toBe(1);
    expect(transport.markers(), 'publish puts the route marker: the pattern, the name and the revision live in the key')
      .toEqual([`pages/published/${encodeURIComponent('/v2')}~home~1`]);
    const afterPublish = await repo.load('pages', 'home');
    expect(afterPublish.meta.live).toBe(1);
    expect(afterPublish.doc, 'published version is pure content').toEqual({ ...page, pattern: '/v2' });
    expect((await repo.listDrafts('pages', 'home')), 'the published draft became a version').toEqual([]);
    await rejects(() => repo.loadDraft('pages', 'home', firstId), 'NO_DRAFT');

    // draft from live → a copy with lineage; second publish archives the first version
    const fromLive = await repo.createDraft('pages', 'home');
    expect(fromLive.doc.baseRev, 'the draft remembers which version it forked').toBe(1);
    expect(fromLive.doc.pattern).toBe('/v2');
    expect(await repo.publish('pages', 'home', fromLive.id)).toBe(2);
    expect(transport.markers(), 'a re-publish swaps the marker: exactly one per live page').toEqual([`pages/published/${encodeURIComponent('/v2')}~home~2`]);
    const two = await repo.load('pages', 'home');
    expect(two.meta.versions['1']).toBe('archived');
    expect((await repo.load('pages', 'home', 1)).doc.pattern, 'archived version still readable').toBe('/v2');
    await rejects(() => repo.createDraft('pages', 'home', 9), 'NO_REVISION');

    // fork: the GIVEN doc survives under a fresh identity with a restarted chain
    const forked = await repo.forkDraft('pages', 'home', { ...page, pattern: '/mine', seq: 7, baseRev: 2 });
    expect(forked.doc.seq, 'a fork restarts the write chain').toBe(1);
    expect(forked.doc.baseRev, 'lineage rides along').toBe(2);
    expect(forked.doc.pattern, 'the local working copy is what survives').toBe('/mine');

    // discard removes the draft file; versions are untouched
    await repo.discardDraft('pages', 'home', forked.id);
    expect(await repo.listDrafts('pages', 'home')).toEqual([]);
    expect(maxRevision((await repo.load('pages', 'home')).meta)).toBe(2);

    // delete entity → gone entirely
    await repo.delete('pages', 'home');
    expect(transport.markers(), 'deleting the page takes its marker with it').toEqual([]);
    expect(await repo.list('pages')).toEqual([]);
    await rejects(() => repo.load('pages', 'home'), 'NOT_FOUND');
    await rejects(() => repo.load('pages', 'nope'), 'NOT_FOUND');

    // prefabs: same machine + type in the meta
    const prefab = { root: { id: 'r', reference: CMP, children: [] } };
    const prefabDraft = await repo.create('prefabs', 'promo', prefab, 'common', 'unit');
    const loadedPrefab = await repo.loadDraft('prefabs', 'promo', prefabDraft);
    expect(loadedPrefab.doc.root.id).toBe('r');
    await repo.publish('prefabs', 'promo', prefabDraft);
    const livePrefab = await repo.load('prefabs', 'promo');
    expect(livePrefab.meta.type).toBe('unit');
    expect(livePrefab.meta.live).toBe(1);
  });
});
